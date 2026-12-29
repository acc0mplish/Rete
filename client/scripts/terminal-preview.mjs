import { pathToFileURL } from "node:url";
import { createTerminalSurface } from "../src/lib/terminal-surface.ts";

export function runTerminalPreview(args, env, stdout, stderr) {
  const language = args.includes("--ko") ? "ko" : "en";
  const flags = language === "ko" ? args.filter((flag) => flag !== "--ko") : args;
  const optIn = flags.includes("--preview");
  const kitty = flags.includes("--confirm-kitty");
  const sixel = flags.includes("--confirm-sixel");
  if (!optIn || kitty === sixel || flags.length !== 2 || args.length - flags.length > 1) {
    stderr.write(language === "ko"
      ? "사용법: node client/scripts/terminal-preview.mjs --preview (--confirm-kitty | --confirm-sixel) [--ko]\n"
      : "Usage: node client/scripts/terminal-preview.mjs --preview (--confirm-kitty | --confirm-sixel) [--ko]\n");
    return 2;
  }

  const term = env.TERM ?? "";
  const multiplexed = Boolean(env.TMUX || env.STY || env.ZELLIJ || env.ZELLIJ_SESSION_NAME)
    || /^(tmux|screen)(-|$)/.test(term);
  // The flag attests to support verified by the operator on this TTY.
  // TERM additionally has to match a known terminal family.
  const surface = createTerminalSurface(() => ({
    access: {
      featureEnabled: true, policyAllowed: true, tier: "free",
      senderCapable: true, receiverCapable: true, userApproved: optIn,
    },
    capabilities: {
      outputIsTty: stdout.isTTY === true,
      route: multiplexed ? "multiplexed" : "direct",
      kittyConfirmed: kitty && term === "xterm-kitty",
      sixelConfirmed: sixel && ["mlterm", "foot", "foot-direct"].includes(term),
    },
  }), (graphics) => stdout.write(graphics), language);

  const width = 48;
  const height = 24;
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      pixels[offset] = x < 24 ? 255 : 0;
      pixels[offset + 1] = y < 12 ? 255 : 0;
      pixels[offset + 2] = (x < 24) === (y < 12) ? 255 : 0;
    }
  }
  const result = surface.render({ width, height, pixels });
  surface.revoke();
  if (result.ok) return 0;
  stderr.write(`${result.message}\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runTerminalPreview(process.argv.slice(2), process.env, process.stdout, process.stderr);
}
