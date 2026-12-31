import {execFile} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {encodePpm} from './ocr-ppm.mjs';

const LANGUAGES = new Set(['eng', 'kor', 'kor+eng']);
export function createTesseractDetector({executable, language = 'eng'} = {}) {
  if (typeof executable !== 'string' || !isAbsolute(executable)) {
    throw new TypeError('Executable path must be absolute');
  }
  if (!LANGUAGES.has(language)) throw new RangeError('Unsupported Tesseract language');
  return {
    async detect(image, signal) {
      signal?.throwIfAborted();
      const bytes = encodePpm(image);
      return await new Promise((resolve, reject) => {
        let child;
        try {
          child = execFile(
            executable,
            ['stdin', 'stdout', '-l', language, '--psm', '6'],
            {signal, timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 65536, shell: false},
            (error, stdout) => {
              bytes.fill(0);
              if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
                reject(Object.assign(new Error('Tesseract aborted'), {name: 'AbortError'}));
              } else if (error) {
                reject(new Error('Tesseract OCR failed'));
              } else {
                const rawValue = stdout.trim();
                resolve(rawValue ? [{rawValue}] : []);
              }
            },
          );
        } catch {
          bytes.fill(0);
          reject(new Error('Tesseract OCR failed'));
          return;
        }
        const clear = () => bytes.fill(0);
        child.stdin.on('error', clear);
        child.stdin.end(bytes, clear);
      });
    },
  };
}
