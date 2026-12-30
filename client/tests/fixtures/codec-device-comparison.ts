import { readSync } from "node:fs";
import type { Codec } from "../../src/lib/api.ts";
import { bestCodec } from "../../src/lib/codec.ts";
import { clientProfiles, parseEncoderProbe } from "./codec-encoder.ts";

const boundary = "rete-codec-linux-vm-v1\n";
const maxInputBytes = 1024;
const linuxCodecs = [
  ["h264", "libx264", "h264"],
  ["h265", "libx265", "hevc"],
] as const;

export function compareDevices(input: string) {
  const [mac, linux, extra] = input.split(boundary);
  if (Buffer.byteLength(input) > maxInputBytes || linux === undefined || extra !== undefined) {
    throw new Error("Invalid device comparison envelope");
  }
  const macHardware = parseEncoderProbe(mac).filter(row => row.mode === "hardware-required");
  const [guest, ...lines] = linux.split("\n");
  const provenance = /^linux-vm (apple|kvm|qemu) colima-attested (guest-devices-only|docker isolated-devices-nonroot-no-network)$/.exec(guest);
  if (!provenance || (provenance[2].startsWith("docker ") && provenance[1] !== "apple") ||
      lines.length !== 3 || lines[2] !== "") {
    throw new Error("Invalid Linux VM aggregate");
  }

  const docker = provenance[2].startsWith("docker ");
  const linuxSoftware = linuxCodecs.map(([codec, encoder, format], index) => {
    const line = lines[index];
    if (line === `${codec} software ${encoder} ${format} 320x240 3`) {
      return { codec, encoder, path: "software", width: 320, height: 240, frames: 3 } as const;
    }
    const failure = /^(h264|h265) unavailable (encode|inspect|decode)$/.exec(line);
    if (failure?.[1] === codec) throw new Error(`Linux VM unavailable: ${codec} (${failure[2]})`);
    throw new Error(`Invalid Linux VM observation for ${codec}`);
  });
  for (const row of macHardware) {
    if (row.status === "unavailable") throw new Error(`macOS hardware unavailable: ${row.codec} (${row.stage})`);
    if (row.status !== "ok" || !row.hardware) throw new Error(`macOS acceleration unknown: ${row.codec}`);
  }

  const expected = [
    ["h264", "h264", "selectedRequested", true, true],
    ["h265", "h265", "selectedRequested", true, true],
    ["h265", "h264", "decoderMissing", false, true],
    ["av1", "h265", "hostMissing", true, false],
  ] as const;
  const compareClient = (observed: ("h264" | "h265")[]) => {
    const decoders: Codec[] = ["h264", "h265"];
    const preferred = bestCodec(decoders, observed);
    const profiles = clientProfiles(observed);
    if (preferred !== "h265" || profiles.length !== expected.length ||
        profiles.some(({ usable, profile }, index) => {
          const [selected, request, reason, controller, host] = expected[index];
          const support = profile.support.find(row => row.codec === selected);
          return profile.selected !== selected || profile.requested !== request ||
            profile.encoder !== request || profile.requestReason !== reason ||
            profile.encoderReason !== "encoderMatches" || usable !== (controller && host) ||
            support?.controller !== controller || support?.host !== host;
        })) {
      throw new Error("Client codec selection or diagnosis disagrees with scoped observations");
    }
    return { preferred, profiles };
  };

  return {
    macOS: { path: "hardware", observations: macHardware, ...compareClient(macHardware.map(row => row.codec)) },
    linuxVM: {
      path: "software",
      provenance: {
        virtualization: provenance[1],
        container: docker ? "docker" : null,
        colima: "operator-attested",
        devices: docker ? "isolated-namespace-checked" : "guest-only-assumed",
        nonrootAndLoopbackOnlyChecked: docker,
      },
      observations: linuxSoftware,
      ...compareClient(linuxSoftware.map(row => row.codec)),
    },
  };
}

if (import.meta.main) {
  try {
    if (process.env.RETE_CODEC_DEVICE_COMPARISON !== "1" || process.argv.length !== 2 || process.stdin.isTTY) {
      throw new Error("Device comparison requires opt-in, piped input and no arguments");
    }
    const input = Buffer.alloc(maxInputBytes + 1);
    let size = 0;
    while (size < input.length) {
      const count = readSync(0, input, size, input.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > maxInputBytes) throw new Error("Device comparison input too large");
    console.log(JSON.stringify(compareDevices(input.subarray(0, size).toString("utf8"))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Device comparison failed");
    process.exitCode = 1;
  }
}
