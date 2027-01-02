//! CPU readback for the owned local window capture fallback.
//!
//! Used only when the local, non-agent path has a validated BGRA-capable D3D11
//! device but no usable video device. The captured BGRA texture is copied into
//! one cached staging texture and stripped of row padding into a CPU frame.

use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, anyhow, ensure};
use windows::Graphics::SizeInt32;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE, D3D11_TEXTURE2D_DESC, ID3D11Device,
    ID3D11DeviceChild, ID3D11DeviceContext, ID3D11Multithread, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::core::Interface;

use super::super::check_size;
use super::super::super::dxgi;
use super::super::super::{Frame, FramePool};

pub(super) struct BgraReadback {
    device: ID3D11Device,
    ctx: ID3D11DeviceContext,
    staging: Mutex<Option<(ID3D11Texture2D, u32, u32)>>,
}

impl BgraReadback {
    pub(super) fn new(device: ID3D11Device, ctx: ID3D11DeviceContext) -> Result<Self> {
        // The capture and readback calls share the immediate context.
        unsafe {
            let mt: ID3D11Multithread = ctx.cast().context("ID3D11Multithread")?;
            let _ = mt.SetMultithreadProtected(true);
        }
        Ok(Self {
            device,
            ctx,
            staging: Mutex::new(None),
        })
    }

    pub(super) fn device(&self) -> &ID3D11Device {
        &self.device
    }

    pub(super) fn copy_frame(
        &self,
        pool: &mut FramePool,
        tex: &ID3D11Texture2D,
        w: u32,
        h: u32,
    ) -> Result<Arc<Frame>> {
        let dims = Dimensions::new(w, h)?;
        validate_source(tex, &self.device, w, h)?;

        let mut staging = self
            .staging
            .lock()
            .map_err(|_| anyhow!("staging texture lock poisoned"))?;
        let staging_tex = match staging.as_ref() {
            Some((tex, sw, sh)) if (*sw, *sh) == (w, h) => tex.clone(),
            _ => {
                let tex = dxgi::staging_texture(&self.device, w, h)?;
                *staging = Some((tex.clone(), w, h));
                tex
            }
        };

        let frame = (|| -> Result<Arc<Frame>> {
            // SAFETY: both resources are live, belong to this device, and have
            // the same validated size and BGRA8 UNORM single-sample layout.
            unsafe {
                self.ctx.CopyResource(&staging_tex, tex);
            }
            let mapped = MappedTexture::map(&self.ctx, &staging_tex)?;
            let (layout, data) = mapped_source(&mapped.subresource, dims)?;

            let mut output = pool.checkout(w, h);
            let frame = Arc::get_mut(&mut output).expect("checked out");
            let pixels = frame.pixels_mut();
            // SAFETY: `data` is non-null and describes a mapped texture with at
            // least the span validated by `MappedLayout::new`. `pixels` can hold
            // the tightly packed output, and padding bytes are never read.
            unsafe {
                copy_rows(data, layout, pixels)?;
            }
            Ok(output)
        })();

        match frame {
            Ok(frame) => {
                pool.keep(&frame);
                Ok(frame)
            }
            Err(e) => {
                // Never let a later copy reuse contents from a failed map/copy.
                *staging = None;
                Err(e)
            }
        }
    }
}

fn check_dimensions(w: u32, h: u32) -> Result<()> {
    let width = i32::try_from(w).map_err(|_| anyhow!("invalid window dimensions"))?;
    let height = i32::try_from(h).map_err(|_| anyhow!("invalid window dimensions"))?;
    check_size(SizeInt32 { Width: width, Height: height })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Dimensions {
    row_bytes: usize,
    height: usize,
    output_len: usize,
}

impl Dimensions {
    fn new(w: u32, h: u32) -> Result<Self> {
        check_dimensions(w, h)?;
        let row_bytes = (w as usize)
            .checked_mul(4)
            .ok_or_else(|| anyhow!("window dimensions overflow"))?;
        let height = h as usize;
        let output_len = row_bytes
            .checked_mul(height)
            .ok_or_else(|| anyhow!("window dimensions overflow"))?;
        ensure!(
            row_bytes > 0 && height > 0,
            "invalid window dimensions"
        );
        ensure!(
            output_len <= isize::MAX as usize,
            "window dimensions are too large"
        );
        Ok(Self {
            row_bytes,
            height,
            output_len,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct MappedLayout {
    row_bytes: usize,
    height: usize,
    pitch: usize,
    output_len: usize,
}

impl MappedLayout {
    fn new(dims: Dimensions, row_pitch: u32) -> Result<Self> {
        let pitch = row_pitch as usize;
        ensure!(pitch >= dims.row_bytes, "mapped row pitch is too small");
        ensure!(pitch % 4 == 0, "mapped row pitch is not pixel-aligned");
        let mapped_len = pitch
            .checked_mul(dims.height - 1)
            .and_then(|bytes| bytes.checked_add(dims.row_bytes))
            .ok_or_else(|| anyhow!("mapped texture size overflow"))?;
        ensure!(
            mapped_len <= isize::MAX as usize && dims.output_len <= isize::MAX as usize,
            "mapped texture is too large"
        );
        Ok(Self {
            row_bytes: dims.row_bytes,
            height: dims.height,
            pitch,
            output_len: dims.output_len,
        })
    }
}

fn mapped_source(
    mapped: &D3D11_MAPPED_SUBRESOURCE,
    dims: Dimensions,
) -> Result<(MappedLayout, *const u8)> {
    let data = mapped.pData as *const u8;
    ensure!(!data.is_null(), "mapped texture is null");
    let layout = MappedLayout::new(dims, mapped.RowPitch)?;
    Ok((layout, data))
}

/// SAFETY: `src` must be valid for reads of `layout.row_bytes` bytes at every
/// row offset `y * layout.pitch` for `y < layout.height`.
unsafe fn copy_rows(src: *const u8, layout: MappedLayout, dst: &mut [u8]) -> Result<()> {
    ensure!(dst.len() >= layout.output_len, "output buffer is too small");
    for y in 0..layout.height {
        let src_offset = y * layout.pitch;
        let dst_offset = y * layout.row_bytes;
        // SAFETY: the layout constructor checked all offsets and lengths against
        // `isize::MAX`; only the row's pixels are copied, never its padding.
        unsafe {
            std::ptr::copy_nonoverlapping(
                src.add(src_offset),
                dst.as_mut_ptr().add(dst_offset),
                layout.row_bytes,
            );
        }
    }
    Ok(())
}

fn validate_desc(desc: &D3D11_TEXTURE2D_DESC, w: u32, h: u32) -> Result<()> {
    ensure!(
        (desc.Width, desc.Height) == (w, h),
        "unexpected capture texture size"
    );
    ensure!(
        desc.Format == DXGI_FORMAT_B8G8R8A8_UNORM,
        "unexpected capture texture format"
    );
    ensure!(
        desc.SampleDesc.Count == 1 && desc.SampleDesc.Quality == 0,
        "unexpected capture texture sampling"
    );
    ensure!(
        desc.MipLevels == 1 && desc.ArraySize == 1,
        "unexpected capture texture layout"
    );
    Ok(())
}

fn validate_source(
    tex: &ID3D11Texture2D,
    device: &ID3D11Device,
    w: u32,
    h: u32,
) -> Result<()> {
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { tex.GetDesc(&mut desc) };
    validate_desc(&desc, w, h)?;
    let child = tex.cast::<ID3D11DeviceChild>()?;
    let source_device = unsafe { child.GetDevice() }.context("capture texture has no device")?;
    ensure!(
        source_device.as_raw() == device.as_raw(),
        "capture texture belongs to a different device"
    );
    Ok(())
}

struct MappedTexture<'a> {
    ctx: &'a ID3D11DeviceContext,
    tex: &'a ID3D11Texture2D,
    subresource: D3D11_MAPPED_SUBRESOURCE,
}

impl<'a> MappedTexture<'a> {
    fn map(ctx: &'a ID3D11DeviceContext, tex: &'a ID3D11Texture2D) -> Result<Self> {
        let mut subresource = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe { ctx.Map(tex, 0, D3D11_MAP_READ, 0, Some(&mut subresource)) }
            .context("Map")?;
        Ok(Self {
            ctx,
            tex,
            subresource,
        })
    }
}

impl Drop for MappedTexture<'_> {
    fn drop(&mut self) {
        // Always balance a successful Map, including all early-return errors.
        unsafe {
            self.ctx.Unmap(self.tex, 0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Graphics::Direct3D11::D3D11_USAGE_DEFAULT;
    use windows::Win32::Graphics::Dxgi::Common::{
        DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_SAMPLE_DESC,
    };

    fn descriptor() -> D3D11_TEXTURE2D_DESC {
        D3D11_TEXTURE2D_DESC {
            Width: 8,
            Height: 6,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_DEFAULT,
            BindFlags: 0,
            CPUAccessFlags: 0,
            MiscFlags: 0,
        }
    }

    #[test]
    fn rejects_incompatible_capture_texture_descriptors() {
        assert!(validate_desc(&descriptor(), 8, 6).is_ok());

        let mut d = descriptor();
        d.Width = 9;
        assert!(validate_desc(&d, 8, 6).is_err(), "wrong width");
        let mut d = descriptor();
        d.Height = 7;
        assert!(validate_desc(&d, 8, 6).is_err(), "wrong height");
        let mut d = descriptor();
        d.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
        assert!(validate_desc(&d, 8, 6).is_err(), "wrong format");
        let mut d = descriptor();
        d.SampleDesc.Count = 2;
        assert!(validate_desc(&d, 8, 6).is_err(), "multisampled");
        let mut d = descriptor();
        d.SampleDesc.Quality = 1;
        assert!(validate_desc(&d, 8, 6).is_err(), "sample quality");
        let mut d = descriptor();
        d.MipLevels = 2;
        assert!(validate_desc(&d, 8, 6).is_err(), "mip levels");
        let mut d = descriptor();
        d.ArraySize = 2;
        assert!(validate_desc(&d, 8, 6).is_err(), "array size");
    }

    #[test]
    fn strips_padded_rows_without_copying_padding() {
        let (w, h) = (3u32, 4u32);
        let row_bytes = w as usize * 4;
        let pitch = 256usize;
        let dims = Dimensions::new(w, h).unwrap();

        let mut tight = Vec::new();
        let mut mapped = vec![0xEEu8; pitch * h as usize];
        for y in 0..h as usize {
            for x in 0..w as usize {
                let px = [x as u8, y as u8, 0x5A, 0xFF];
                tight.extend_from_slice(&px);
                let offset = y * pitch + x * 4;
                mapped[offset..offset + 4].copy_from_slice(&px);
            }
            mapped[y * pitch + row_bytes..(y + 1) * pitch].fill(0xEE);
        }

        let desc = D3D11_MAPPED_SUBRESOURCE {
            pData: mapped.as_mut_ptr().cast(),
            RowPitch: pitch as u32,
            DepthPitch: (pitch * h as usize) as u32,
        };
        let (layout, data) = mapped_source(&desc, dims).unwrap();
        assert_eq!(layout.output_len, tight.len());
        let mut out = vec![0u8; dims.output_len];
        unsafe { copy_rows(data, layout, &mut out).unwrap() };
        assert_eq!(out, tight);
        assert!(out.iter().all(|&b| b != 0xEE), "padding leaked into output");
        assert!(
            unsafe { copy_rows(data, layout, &mut out[..tight.len() - 1]) }.is_err(),
            "output must fit the whole texture"
        );
    }

    #[test]
    fn rejects_invalid_dimensions_and_mapped_pitches() {
        assert!(Dimensions::new(0, 4).is_err(), "zero width");
        assert!(Dimensions::new(4, 0).is_err(), "zero height");
        assert!(Dimensions::new(16385, 1).is_err(), "width over limit");
        assert!(Dimensions::new(8192, 4321).is_err(), "area over limit");
        assert!(Dimensions::new(u32::MAX, 1).is_err(), "width not i32");

        let dims = Dimensions::new(4, 4).unwrap();
        assert!(MappedLayout::new(dims, 0).is_err(), "zero pitch");
        assert!(
            MappedLayout::new(dims, 15).is_err(),
            "pitch below row width"
        );
        assert!(
            MappedLayout::new(dims, 18).is_err(),
            "pitch not pixel-aligned"
        );
        assert!(MappedLayout::new(dims, 16).is_ok());

        let mut mapped = D3D11_MAPPED_SUBRESOURCE {
            pData: std::ptr::null_mut(),
            RowPitch: 16,
            DepthPitch: 0,
        };
        assert!(mapped_source(&mapped, dims).is_err(), "null pointer");
        let mut bytes = [0u8; 64];
        mapped.pData = bytes.as_mut_ptr().cast();
        mapped.RowPitch = 15;
        assert!(
            mapped_source(&mapped, dims).is_err(),
            "mapped pitch below row width"
        );
        mapped.RowPitch = 18;
        assert!(
            mapped_source(&mapped, dims).is_err(),
            "mapped pitch not pixel-aligned"
        );
        mapped.RowPitch = 16;
        assert!(mapped_source(&mapped, dims).is_ok());
    }
}
