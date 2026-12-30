import { spawnSync } from "node:child_process";
import type { Codec } from "../../src/lib/api.ts";
import { codecProfile } from "../../src/lib/codec-compatibility.ts";
import { bestCodec, codecUsable, splitAnnexB } from "../../src/lib/codec.ts";

const modes = ["hardware-required", "hardware-disabled"] as const;
const codecs = ["h264", "h265"] as const;
const failureStages = [
  "create", "prepare", "pixels", "encode", "drain", "sample", "property", "mode", "encoderID", "encoderList",
];

type Mode = typeof modes[number];
type ProbeCodec = typeof codecs[number];
type Observation = { mode: Mode; codec: ProbeCodec } & (
  | { status: "ok"; evidence: "property" | "list-property"; hardware: boolean; frames: 3 }
  | { status: "unknown"; evidence: "selected-id"; frames: 3 }
  | { status: "unavailable"; stage: string }
);

export function parseEncoderProbe(stdout: string): Observation[] {
  const lines = stdout.split("\n");
  if (lines.length !== 6 || lines[0] !== "rete-codec-probe-v3" || lines[5] !== "") {
    throw new Error("Invalid encoder probe aggregate");
  }
  return modes.flatMap((mode, modeIndex) => codecs.map((codec, codecIndex): Observation => {
    const parts = lines[1 + modeIndex * codecs.length + codecIndex].split(" ");
    const [actualMode, actualCodec, status, value, detail, count] = parts;
    if (actualMode === mode && actualCodec === codec) {
      if (parts.length === 4 && status === "unavailable" && failureStages.includes(value)) {
        return { mode, codec, status, stage: value };
      }
      const hardware = mode === "hardware-required";
      if (parts.length === 6 && status === "ok" &&
          (value === "property" || (!hardware && value === "list-property")) &&
          detail === String(hardware) && count === "3") {
        return { mode, codec, status, evidence: value, hardware: detail === "true", frames: 3 };
      }
      if (!hardware && parts.length === 5 && status === "unknown" && detail === "3" && value === "selected-id") {
        return { mode, codec, status, evidence: value, frames: 3 };
      }
    }
    throw new Error(`Invalid encoder probe observation for ${mode}/${codec}`);
  }));
}

export function compareEncoderProbe(stdout: string) {
  const observations = parseEncoderProbe(stdout);
  const unavailable = observations.flatMap(row => row.status === "unavailable"
    ? [`${row.mode}/${row.codec} (${row.stage})`]
    : row.status === "unknown" ? [`${row.mode}/${row.codec} (acceleration unknown, selected-id)`] : []);
  if (unavailable.length) {
    throw new Error(`Encoder probe unavailable: ${unavailable.join(", ")}`);
  }

  return modes.map(mode => {
    const observed = observations.filter(row => row.mode === mode && row.status === "ok");
    return { mode, profiles: clientProfiles(observed.map(row => row.codec)) };
  });
}

export function clientProfiles(hostCodecs: ProbeCodec[]) {
  // Controller lists and the scoped capability report belong to this fixture.
  const scenarios: { selected: Codec; decoders: Codec[] }[] = [
    { selected: "h264", decoders: ["h265", "h264"] },
    { selected: "h265", decoders: ["h265", "h264"] },
    { selected: "h265", decoders: ["h264"] },
    { selected: "av1", decoders: ["av1", "h265", "h264"] },
  ];
  return scenarios.map(({ selected, decoders }) => {
    const usable = codecUsable(selected, decoders, hostCodecs);
    const requested = usable ? selected : bestCodec(decoders, hostCodecs);
    const encoder = hostCodecs.find(codec => codec === requested) ?? null;
    return {
      usable,
      profile: codecProfile(selected, decoders, {
        requestedCodec: requested, encoderCodec: encoder, hostCodecs,
      }),
    };
  });
}

export function compareSoftwareEncoders() {
  if (process.env.RETE_CODEC_FFMPEG_PROBE !== "1") throw new Error("Software probe disabled");
  const observed: ProbeCodec[] = [];
  for (const [codec, encoder, format] of [
    ["h264", "libx264", "h264"],
    ["h265", "libx265", "hevc"],
  ] as const) {
    const result = spawnSync("ffmpeg", [
      "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
      "-protocol_whitelist", "pipe", "-f", "rawvideo", "-pixel_format", "yuv420p",
      "-video_size", "320x240", "-framerate", "30", "-i", "pipe:0",
      "-map", "0:v:0", "-map_metadata", "-1", "-frames:v", "3",
      "-c:v", encoder, "-threads", "1", "-g", "1",
      ...(codec === "h265" ? ["-x265-params", "pools=none:info=0:log-level=error"] : []),
      "-bsf:v", codec === "h264" ? "filter_units=remove_types=6" : "filter_units=remove_types=39|40",
      "-f", format, "pipe:1",
    ], {
      input: Buffer.alloc(320 * 240 * 3 / 2 * 3),
      env: { PATH: process.env.PATH },
      timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    });
    if (!observed.length && (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return null;
    }
    if (result.error || result.signal || result.status !== 0) throw new Error(`${encoder} encode failed`);
    const units = splitAnnexB(result.stdout);
    const types = units.map(unit => codec === "h264" ? unit[0] & 31 : (unit[0] >> 1) & 63);
    const headers = codec === "h264" ? [7, 8] : [32, 33, 34];
    const pictures = units.filter((unit, i) => codec === "h264"
      ? types[i] === 5 && unit.length > 2 && (unit[1] & 128)
      : [19, 20, 21].includes(types[i]) && unit.length > 3 && (unit[2] & 128));
    if (!headers.every(type => types.includes(type)) || pictures.length !== 3) {
      throw new Error(`${encoder} invalid parameter sets or picture count`);
    }
    observed.push(codec);
  }
  return clientProfiles(observed);
}
