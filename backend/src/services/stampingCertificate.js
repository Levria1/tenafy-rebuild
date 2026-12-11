const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { StampingError } = require('./stampingWorkflow');

const compact = s => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
function matchesCertificate(text, reference, number) {
  return compact(reference).length >= 4 && compact(number).length >= 4 && /stamp\s+certificate/i.test(text) && compact(text).includes(compact(reference)) && compact(text).includes(compact(number));
}
async function validateCertificate(bytes, reference, number) {
  if (!Buffer.isBuffer(bytes) || bytes.length > 8 * 1024 * 1024 || bytes.subarray(0, 5).toString() !== '%PDF-') {
    throw new StampingError('Upload the IRD stamp certificate PDF (maximum 8 MB).');
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { bytes }, resourceLimits: { maxOldGenerationSizeMb: 128 } });
    const timer = setTimeout(() => { void worker.terminate(); reject(new StampingError('Certificate could not be verified. Keep the job pending and check it manually.')); }, 10000);
    const finish = (error, text) => {
      clearTimeout(timer); void worker.terminate();
      if (error || !matchesCertificate(text, reference, number)) reject(new StampingError('The PDF must be a stamp certificate containing this application’s IRD reference and certificate number.'));
      else resolve();
    };
    worker.once('message', message => finish(message.error, message.text));
    worker.once('error', () => finish(true, ''));
    worker.once('exit', code => { if (code !== 0) { clearTimeout(timer); reject(new StampingError('Certificate verification stopped.')); } });
  });
}
if (!isMainThread) {
  (async () => {
    const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
    const task = pdfjs.getDocument({ data: new Uint8Array(workerData.bytes), isEvalSupported: false, disableFontFace: true });
    const pdf = await task.promise;
    if (pdf.numPages < 1 || pdf.numPages > 10) throw Error();
    let text = '';
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i); const content = await page.getTextContent();
      text += content.items.map(x => x.str || '').join(' ') + '\n';
      if (text.length > 100000) throw Error();
    }
    await task.destroy();
    parentPort.postMessage({ text });
  })().catch(() => parentPort.postMessage({ error: true }));
}
module.exports = { validateCertificate, matchesCertificate };
