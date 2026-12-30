import CoreMedia
import CoreVideo
import Darwin
import Foundation
import VideoToolbox

private let width = 320
private let height = 240
private let frameCount = 3
private let frameDuration = CMTime(value: 1, timescale: 30)

private final class EncodedFrames {
    private let lock = NSLock()
    private var timestamps = Set<Int64>()
    private var invalid = false

    func record(_ status: OSStatus, _ flags: VTEncodeInfoFlags, _ sample: CMSampleBuffer?,
                _ codec: CMVideoCodecType) {
        lock.lock()
        defer { lock.unlock() }
        guard status == noErr, !flags.contains(.frameDropped),
              let sample, CMSampleBufferDataIsReady(sample),
              CMSampleBufferGetNumSamples(sample) == 1,
              let data = CMSampleBufferGetDataBuffer(sample), CMBlockBufferGetDataLength(data) > 0,
              let format = CMSampleBufferGetFormatDescription(sample),
              CMFormatDescriptionGetMediaSubType(format) == codec else {
            invalid = true
            return
        }
        let dimensions = CMVideoFormatDescriptionGetDimensions(format)
        let timestamp = CMSampleBufferGetPresentationTimeStamp(sample)
        let index = CMTimeConvertScale(timestamp, timescale: 30, method: .default).value
        guard dimensions.width == Int32(width), dimensions.height == Int32(height),
              timestamp.isNumeric, (0..<Int64(frameCount)).contains(index),
              CMTimeCompare(timestamp, CMTime(value: index, timescale: 30)) == 0,
              timestamps.insert(index).inserted else {
            invalid = true
            return
        }
    }

    var complete: Bool {
        lock.lock()
        defer { lock.unlock() }
        return !invalid && timestamps.count == frameCount
    }
}

private enum ProbeFailure: String, Error {
    case create, prepare, pixels, encode, drain, sample, property, mode, encoderID, encoderList
}

private func readProperty(_ session: VTCompressionSession, _ key: CFString) throws -> CFTypeRef? {
    var property: Unmanaged<CFTypeRef>?
    let status = VTSessionCopyProperty(session, key: key, allocator: kCFAllocatorDefault, valueOut: &property)
    let value = property?.takeRetainedValue()
    if status == kVTPropertyNotSupportedErr, value == nil { return nil }
    guard status == noErr, let value else { throw ProbeFailure.property }
    return value
}

private func encoderID(_ value: CFTypeRef?) throws -> String? {
    guard let value else { return nil }
    guard CFGetTypeID(value) == CFStringGetTypeID(), let id = value as? String,
          !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          !id.utf8.contains(0) else { throw ProbeFailure.encoderID }
    return id
}

private func disabledCandidates(_ codec: CMVideoCodecType, excluding hardwareID: String) throws -> [Data: String] {
    var list: CFArray?
    guard VTCopyVideoEncoderList(nil, &list) == noErr,
          let list, let rows = (list as NSArray) as? [[String: AnyObject]] else { throw ProbeFailure.encoderList }
    var seen = Set<Data>()
    var candidates = [Data: String]()
    for row in rows {
        guard let number = row[kVTVideoEncoderList_CodecType as String] as? NSNumber,
              CFGetTypeID(number) == CFNumberGetTypeID(),
              let code = UInt32(exactly: number.doubleValue) else { throw ProbeFailure.encoderList }
        guard code == codec else { continue }
        guard let id = try encoderID(row[kVTVideoEncoderList_EncoderID as String]),
              seen.insert(Data(id.utf8)).inserted else { throw ProbeFailure.encoderList }
        let accelerated = row[kVTVideoEncoderList_IsHardwareAccelerated as String]
        if let accelerated {
            guard CFGetTypeID(accelerated) == CFBooleanGetTypeID() else { throw ProbeFailure.encoderList }
            if CFEqual(accelerated, kCFBooleanTrue) { continue }
        }
        if !id.utf8.elementsEqual(hardwareID.utf8) {
            candidates[Data(id.utf8)] = accelerated == nil ? "unknown selected-id" : "ok list-property false"
        }
    }
    return candidates
}

private func solidFrame(_ index: Int) throws -> CVPixelBuffer {
    let attributes = [kCVPixelBufferIOSurfacePropertiesKey as String: NSDictionary()] as CFDictionary
    var buffer: CVPixelBuffer?
    guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA,
                              attributes, &buffer) == kCVReturnSuccess, let buffer,
          CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else {
        throw ProbeFailure.pixels
    }
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw ProbeFailure.pixels }
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    memset(base, 0, CVPixelBufferGetDataSize(buffer))
    for y in 0..<height {
        let row = base.advanced(by: y * stride).assumingMemoryBound(to: UInt8.self)
        for x in 0..<width {
            row[x * 4] = UInt8(32 + index * 48)
            row[x * 4 + 1] = 96
            row[x * 4 + 2] = 160
            row[x * 4 + 3] = 255
        }
    }
    return buffer
}

private func encode(_ codec: CMVideoCodecType, hardware: Bool)
    throws -> (accelerated: Bool?, id: String?) {
    var specification: [String: Any] = [
        kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder as String: hardware,
    ]
    if hardware {
        specification[kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder as String] = true
    }
    let frames = EncodedFrames()
    var session: VTCompressionSession?
    let created = VTCompressionSessionCreate(
        allocator: kCFAllocatorDefault, width: Int32(width), height: Int32(height), codecType: codec,
        encoderSpecification: specification as CFDictionary, imageBufferAttributes: nil,
        compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &session
    )
    guard created == noErr, let session else { throw ProbeFailure.create }
    defer { VTCompressionSessionInvalidate(session) }
    guard VTCompressionSessionPrepareToEncodeFrames(session) == noErr else { throw ProbeFailure.prepare }

    for index in 0..<frameCount {
        let buffer = try solidFrame(index)
        var flags = VTEncodeInfoFlags()
        let status = VTCompressionSessionEncodeFrame(
            session, imageBuffer: buffer, presentationTimeStamp: CMTime(value: Int64(index), timescale: 30),
            duration: frameDuration, frameProperties: nil, infoFlagsOut: &flags
        ) { status, flags, sample in
            frames.record(status, flags, sample, codec)
        }
        guard status == noErr, !flags.contains(.frameDropped) else { throw ProbeFailure.encode }
    }
    guard VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid) == noErr else {
        throw ProbeFailure.drain
    }
    guard frames.complete else { throw ProbeFailure.sample }
    let property = try readProperty(session, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder)
    if let property {
        guard CFGetTypeID(property) == CFBooleanGetTypeID() else { throw ProbeFailure.property }
        guard CFEqual(property, kCFBooleanTrue) == hardware else { throw ProbeFailure.mode }
        if !hardware { return (false, nil) }
    } else if hardware { throw ProbeFailure.property }
    let id = try encoderID(readProperty(session, kVTCompressionPropertyKey_EncoderID))
    return (property.map { CFEqual($0, kCFBooleanTrue) }, id)
}

private func disabledEvidence(_ codec: CMVideoCodecType, hardwareID: String?) throws -> String {
    let observed = try encode(codec, hardware: false)
    if observed.accelerated == false { return "ok property false" }
    guard let hardwareID, let id = observed.id, !id.utf8.elementsEqual(hardwareID.utf8) else {
        throw ProbeFailure.encoderID
    }
    let candidates = try disabledCandidates(codec, excluding: hardwareID)
    guard let evidence = candidates[Data(id.utf8)] else { throw ProbeFailure.encoderList }
    return evidence
}

print("rete-codec-probe-v3")
var unavailable = false
var hardwareIDs = [CMVideoCodecType: String]()
for (mode, hardware) in [("hardware-required", true), ("hardware-disabled", false)] {
    for (name, codec) in [("h264", kCMVideoCodecType_H264), ("h265", kCMVideoCodecType_HEVC)] {
        do {
            let evidence: String
            if hardware {
                hardwareIDs[codec] = try encode(codec, hardware: true).id
                evidence = "ok property true"
            } else {
                evidence = try disabledEvidence(codec, hardwareID: hardwareIDs[codec])
            }
            if evidence.hasPrefix("unknown ") { unavailable = true }
            print("\(mode) \(name) \(evidence) \(frameCount)")
        } catch {
            unavailable = true
            let failure = (error as? ProbeFailure)?.rawValue ?? "encode"
            print("\(mode) \(name) unavailable \(failure)")
        }
    }
}
exit(unavailable ? 2 : 0)
