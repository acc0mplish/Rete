# Synthetic stylus application receipt

From the checkout root, with local client dependencies, Python Playwright and its
Chromium executable already installed:

```sh
(cd client && node --test tests/stylus-application.test.ts tests/stylus-channel.test.ts tests/stylus-receiver.test.ts tests/stylus-build.test.ts)
(source /Users/yong/DEV/Rete/.local/rete-forge/activate && python3 client/tests/browser/check_stylus_application.py)
```

The browser check bundles the optional entry both ways. With the flag disabled
it checks for a single entry chunk with no stylus implementation modules.
Playwright serves the enabled page and its scripts through routes in an offline
Chromium context at the fixture-only origin. The fixture dispatches synthetic
pointer input on local DOM elements.

The drawing app uses only its listener's inputs. It checks received phase,
position, pressure and tilt in order, eraser identity through release, and
cancellation on policy withdrawal, device replacement and connection
replacement. Separately it samples its canvas for pressure-dependent width,
localized erasure, and stable pixels after release or cancellation. Rejected
inputs must leave both observations unchanged. Window listeners check that
admitted pointer events stay on the stylus path and unrelated input propagates.

The fixture uses no OS input injection or drivers. Windows Ink and physical
Linux pen delivery require separate verification.
