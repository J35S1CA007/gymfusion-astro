import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import test from 'node:test';

const appRoot = new URL('../', import.meta.url);
const readAppFile = (path) => readFile(new URL(path, appRoot), 'utf8');
const readAppBytes = (path) => readFile(new URL(path, appRoot));
const expectedPdfHash = 'e1353d3ead23a7bd553ccecbb64c4f5f671166efae5ed3a23add7b63338636b3';
const policyHref = '/assets/documents/privacy-policy/v1.1/GYMFUSION_Privacy_Policy_V1.1.pdf';

for (const variant of ['desktop-eoi-part-1.html', 'mobile-eoi-part-1.html']) {
  test(`${variant}: EOI process copy, hierarchy and privacy fallback`, async () => {
    const html = await readAppFile(`public/${variant}`);
    assert.match(html, /Access and complete the remaining three Expression of Interest forms\./);
    assert.doesNotMatch(html, /Access and complete Part 2, the remaining three/);
    assert.match(html, /All remaining forms must be completed within <strong>14 days<\/strong> of submitting Part 1/);

    const deadline = html.match(/<li>All remaining forms must be completed within <strong>14 days<\/strong>[^]*?<\/li>/)?.[0];
    assert.ok(deadline, '14-day list item exists');
    assert.match(deadline, /<ul>\s*<li class="eoi-process-archive-warning">/);
    assert.match(deadline, /If all required forms and\/or supporting evidence are <strong>not received within this timeframe,?<\/strong>/);
    assert.match(deadline, /accordance with our <a class="eoi-process-policy-link"[^>]*>Privacy Policy<\/a>\. <strong>A new Expression of Interest will need to be submitted to reapply\.<\/strong>/);
    assert.doesNotMatch(deadline, /<br\s*\/?\s*>/i);

    const structured = html.match(/<li>\s*The process is delivered in structured,[^]*?<\/li>/)?.[0];
    assert.ok(structured, 'structured-stages list item exists');
    assert.match(structured, /additional information is requested beyond Part 2/);
    assert.doesNotMatch(structured, /securely archived/);

    assert.match(deadline, new RegExp(`href="${policyHref.replaceAll('/', '\\/')}"`));
    assert.match(deadline, /target="_blank" rel="noopener noreferrer"/);
    assert.match(html, /eoi-process-policy-link/);
  });
}

test('PDF asset is the verified original and served from a versioned same-origin path', async () => {
  const bytes = await readAppBytes('public/assets/documents/privacy-policy/v1.1/GYMFUSION_Privacy_Policy_V1.1.pdf');
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash, expectedPdfHash);
  assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-');
});

test('reusable viewer provides accessible modal, controls, lazy PDF.js, and fallback', async () => {
  const component = await readAppFile('src/components/DocumentViewerModal.astro');
  assert.doesNotMatch(component, /Privacy Policy/, 'viewer content remains document-agnostic');
  assert.match(component, /Version \{version\}\./);
  assert.doesNotMatch(component, /PDF document viewer/);
  for (const required of [
    '<dialog', 'aria-labelledby=', 'aria-describedby=', 'aria-modal="true"',
    'data-page-previous', 'data-page-next', 'data-zoom-out', 'data-zoom-in',
    'data-fit-width', 'Download PDF', 'Open PDF', 'data-viewer-status',
    'data-viewer-error', 'import(\'pdfjs-dist\')',
    'prefers-reduced-motion: reduce', 'dialog.showModal()',
    "dialog.addEventListener('cancel'", 'returnFocus.focus',
    'data-viewer-scroll tabindex="0"', 'role="group" aria-label="PDF controls"',
    'document-viewer__control-visual', 'aria-label="Page indicator"',
    'pageStatus.setAttribute(\'aria-label\', `Page ${currentPage} of ${pdf.numPages}`)',
    'document-viewer__download', 'document-viewer__ghost',
    'title="Open PDF in a new tab"',
    'width: 34px; height: 34px', 'width: 40px; height: 40px',
    'width: 44px; min-width: 44px; height: 44px',
    'width: 48px; min-width: 48px; height: 48px; min-height: 48px',
    '--viewer-gradient: linear-gradient(111deg, #9d0aff 0%, #de0796 31%, #fd1d1d 68%, #fc9e19 100%)',
    'document-viewer__scroll:focus-visible',
    '@media (max-width: 360px)',
    'const INITIAL_ZOOM = 0.85;',
    'const MIN_ZOOM = 0.7;',
    'const MAX_ZOOM = 2.4;',
    'let zoom = INITIAL_ZOOM;',
    'fitWidth?.addEventListener(\'click\', () => { zoom = 1;',
    '.document-viewer::backdrop { background: rgba(12, 2, 17, 0.18); backdrop-filter: blur(6px); }',
  ]) assert.ok(component.includes(required), `viewer includes ${required}`);
  assert.ok(component.includes("import('pdfjs-dist/build/pdf.worker.min.mjs?url')"));
});

test('desktop iframe bridge only intercepts when the parent viewer is ready', async () => {
  const desktop = await readAppFile('public/desktop-eoi-part-1.html');
  assert.match(desktop, /window\.parent\.__GF_DOCUMENT_VIEWER_READY__ !== true/);
  assert.match(desktop, /gf-document-viewer:open/);
  assert.match(desktop, /postMessage\([^]*?window\.location\.origin/);
});
