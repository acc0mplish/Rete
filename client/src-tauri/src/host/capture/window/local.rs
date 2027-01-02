//! Local (non-agent) window capture source: GPU video path, with BGRA readback as a fallback
//! only when the local desktop adapter explicitly lacks video support.
//! CPU readback is never used by the helper or explicit-LUID paths; those stay strictly GPU.

use std::sync::Arc;

use anyhow::{Context, Result, bail};
use windows::Win32::Foundation::E_NOINTERFACE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, ID3D11Device,
    ID3D11Texture2D, ID3D11VideoDevice,
};
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, DXGI_ERROR_UNSUPPORTED, IDXGIFactory4};
use windows::core::Interface;

use super::super::dxgi::{self, D3dSource};
use super::super::{Frame, FramePool};

#[path = "readback.rs"]
mod readback;

pub(super) enum WindowSource {
    Video(Arc<D3dSource>),
    Cpu(readback::BgraReadback),
}

impl WindowSource {
    pub(super) fn open(luid: Option<u64>) -> Result<Self> {
        if mode(luid, crate::winsvc::is_agent()) == Mode::VideoOnly {
            return Ok(Self::Video(super::source(luid)?));
        }
        let dxgi: IDXGIFactory4 =
            unsafe { CreateDXGIFactory1() }.context("CreateDXGIFactory1")?;
        let adapter = unsafe { dxgi.EnumAdapters1(0) }.context("EnumAdapters1")?;
        let (device, ctx) = match dxgi::create_device_once(
            &adapter,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
        ) {
            Ok(pair) => pair,
            Err(e) => match device_failure(Mode::VideoOrCpu, error_code(&e)) {
                OnFailure::RetryBgraOnly => {
                    let (device, ctx) =
                        dxgi::create_device_once(&adapter, D3D11_CREATE_DEVICE_BGRA_SUPPORT)?;
                    return Ok(Self::Cpu(readback::BgraReadback::new(device, ctx)?));
                }
                _ => return Err(e),
            },
        };
        if let Err(e) = device.cast::<ID3D11VideoDevice>() {
            return match video_cast_failure(Mode::VideoOrCpu, Some(e.code())) {
                OnFailure::UseCpu => Ok(Self::Cpu(readback::BgraReadback::new(device, ctx)?)),
                _ => Err(e).context("the device has no video support"),
            };
        }
        Ok(Self::Video(Arc::new(D3dSource::new(device, ctx)?)))
    }

    pub(super) fn video(&self) -> Result<&Arc<D3dSource>> {
        match self {
            Self::Video(source) => Ok(source),
            Self::Cpu(_) => bail!("window capture is not on the GPU"),
        }
    }

    pub(super) fn device(&self) -> &ID3D11Device {
        match self {
            Self::Video(source) => source.device(),
            Self::Cpu(readback) => readback.device(),
        }
    }

    pub(super) fn copy_frame(
        &self,
        pool: &mut FramePool,
        tex: &ID3D11Texture2D,
        w: u32,
        h: u32,
    ) -> Result<Arc<Frame>> {
        match self {
            Self::Video(source) => super::copy_frame(pool, source, tex, w, h),
            Self::Cpu(readback) => readback.copy_frame(pool, tex, w, h),
        }
    }

    #[cfg(test)]
    pub(super) fn is_gpu(&self) -> bool {
        matches!(self, Self::Video(_))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    /// Strict GPU video path; any failure propagates (helper, agent, explicit LUID).
    VideoOnly,
    /// Local default: GPU video first, CPU readback only on explicit unsupported capability.
    VideoOrCpu,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OnFailure {
    Fail,
    RetryBgraOnly,
    UseCpu,
}

fn mode(luid: Option<u64>, agent: bool) -> Mode {
    if luid.is_some() || agent {
        Mode::VideoOnly
    } else {
        Mode::VideoOrCpu
    }
}

fn explicit_unsupported(code: Option<windows::core::HRESULT>) -> bool {
    matches!(code, Some(c) if c == E_NOINTERFACE || c == DXGI_ERROR_UNSUPPORTED)
}

fn device_failure(mode: Mode, code: Option<windows::core::HRESULT>) -> OnFailure {
    if mode == Mode::VideoOrCpu && explicit_unsupported(code) {
        OnFailure::RetryBgraOnly
    } else {
        OnFailure::Fail
    }
}

fn video_cast_failure(mode: Mode, code: Option<windows::core::HRESULT>) -> OnFailure {
    if mode == Mode::VideoOrCpu && matches!(code, Some(c) if c == E_NOINTERFACE) {
        OnFailure::UseCpu
    } else {
        OnFailure::Fail
    }
}

fn error_code(error: &anyhow::Error) -> Option<windows::core::HRESULT> {
    error.chain().find_map(|cause| {
        cause
            .downcast_ref::<windows::core::Error>()
            .map(windows::core::Error::code)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::{E_FAIL, E_INVALIDARG};

    #[test]
    fn agents_and_explicit_luids_never_use_cpu() {
        assert_eq!(mode(None, false), Mode::VideoOrCpu);
        assert_eq!(mode(None, true), Mode::VideoOnly);
        assert_eq!(mode(Some(1), false), Mode::VideoOnly);
    }

    #[test]
    fn only_explicit_unsupported_capability_allows_cpu() {
        for (code, expected) in [
            (Some(E_NOINTERFACE), OnFailure::RetryBgraOnly),
            (Some(DXGI_ERROR_UNSUPPORTED), OnFailure::RetryBgraOnly),
            (Some(E_FAIL), OnFailure::Fail),
            (Some(E_INVALIDARG), OnFailure::Fail),
            (None, OnFailure::Fail),
        ] {
            assert_eq!(device_failure(Mode::VideoOrCpu, code), expected, "{code:?}");
        }
        for code in [
            Some(E_NOINTERFACE),
            Some(DXGI_ERROR_UNSUPPORTED),
            None,
        ] {
            assert_eq!(device_failure(Mode::VideoOnly, code), OnFailure::Fail, "{code:?}");
        }
    }

    #[test]
    fn cast_fallback_requires_e_nointerface_and_cpu_mode() {
        assert_eq!(
            video_cast_failure(Mode::VideoOrCpu, Some(E_NOINTERFACE)),
            OnFailure::UseCpu
        );
        for code in [Some(E_FAIL), Some(DXGI_ERROR_UNSUPPORTED), None] {
            assert_eq!(
                video_cast_failure(Mode::VideoOrCpu, code),
                OnFailure::Fail,
                "{code:?}"
            );
        }
        for code in [Some(E_NOINTERFACE), Some(E_FAIL), None] {
            assert_eq!(
                video_cast_failure(Mode::VideoOnly, code),
                OnFailure::Fail,
                "{code:?}"
            );
        }
    }

    #[test]
    fn error_code_reads_hresult_not_display_text() {
        let real = Err::<(), _>(windows::core::Error::from_hresult(E_NOINTERFACE))
            .context("create")
            .unwrap_err();
        assert_eq!(error_code(&real), Some(E_NOINTERFACE));
        let other = anyhow::Error::new(windows::core::Error::from_hresult(E_FAIL)).context("x");
        assert_eq!(error_code(&other), Some(E_FAIL));
        assert_eq!(error_code(&anyhow::anyhow!("generic failure")), None);
        assert_eq!(error_code(&anyhow::Error::msg("")), None);
    }
}
