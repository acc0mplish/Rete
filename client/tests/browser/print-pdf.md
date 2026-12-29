# Synthetic Chrome PDF delivery

Run from the repository root with Node and the client dependencies already installed, Google Chrome available locally, and Python with Playwright and pypdf already installed.

```sh
python3 client/tests/browser/check_print_pdf.py
```

The checker bundles the opt-in panel in memory. It launches isolated headless Chrome with an offline context and blocked service workers. Playwright `page.pdf()` renders a known synthetic page into memory. pypdf checks that the PDF has one page and the expected heading.

The production panel and queue handle consent, separate release confirmation, cancellation, policy revocation, and a late load after a target change. The fixture sink throws on the first approved delivery attempt. The checker requires the product failure state, an empty output directory, fresh consent and confirmation for retry, and cleared borrowed bytes after both attempts. The successful sink starts one Blob download. Playwright saves it in the private output directory and compares every byte with Chrome's original PDF. Temporary browser downloads use a sibling directory.

The injected error covers the synchronous sink boundary. Chrome download completion and file persistence are checked by the browser checker after the product reports release. The fixture exercises local synthetic delivery only.

Existing queue unit coverage can be run independently from `client`.

```sh
node --test tests/session-print.test.ts
```
