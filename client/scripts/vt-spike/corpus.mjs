import { pathToFileURL } from "node:url";

export const alternateExit = "\x1b[?1049l";
export const primaryLine = "한글 MAIN";
export const alternateLine = "한글 ALT";

export function makeCorpus() {
  const history = "\x1b[32m한글 log\x1b[0m\r\n".repeat(512);
  const primary = `\x1b[24;1H\x1b[2K${primaryLine}`;
  const alternate = `\x1b[?1049h\x1b[H\x1b[2J\x1b[31m${alternateLine}\x1b[0m`;
  return Buffer.from(history + primary + alternate + alternateExit, "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(makeCorpus());
}
