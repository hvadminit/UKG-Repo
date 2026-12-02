// Set up PDF.js worker
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const uploadArea = document.getElementById('uploadArea');
const fileInput = document.getElementById('fileInput');
const fileInfo = document.getElementById('fileInfo');
const fileName = document.getElementById('fileName');
const processBtn = document.getElementById('processBtn');
const progressContainer = document.getElementById('progressContainer');
const progressFill = document.getElementById('progressFill');
const progressText = document.getElementById('progressText');
const results = document.getElementById('results');
const resultsList = document.getElementById('resultsList');
const downloadZipBtn = document.getElementById('downloadZipBtn');
const downloadAllBtn = document.getElementById('downloadAllBtn');
const resetBtn = document.getElementById('resetBtn');
const errorMessage = document.getElementById('errorMessage');

let currentFile = null;
let processedFiles = [];
const OCR_HEADER_PORTION = 0.38;
const OCR_RENDER_SCALE = 2;
const SPARSE_TEXT_THRESHOLD = 12;

uploadArea.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', (e) => {
    if (e.target.files.length > 0) {
        handleFile(e.target.files[0]);
    }
});

uploadArea.addEventListener('dragover', (e) => {
    e.preventDefault();
    uploadArea.classList.add('dragover');
});

uploadArea.addEventListener('dragleave', () => {
    uploadArea.classList.remove('dragover');
});

uploadArea.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadArea.classList.remove('dragover');
    if (e.dataTransfer.files.length > 0) {
        handleFile(e.dataTransfer.files[0]);
    }
});

function handleFile(file) {
    if (file.type !== 'application/pdf') {
        showError('Please upload a PDF file.');
        return;
    }

    currentFile = file;
    fileName.textContent = file.name;
    fileInfo.style.display = 'flex';
    results.style.display = 'none';
    errorMessage.style.display = 'none';
    processedFiles = [];
}

processBtn.addEventListener('click', async () => {
    if (!currentFile) return;

    processBtn.disabled = true;
    processBtn.querySelector('.btn-text').style.display = 'none';
    processBtn.querySelector('.btn-loader').style.display = 'inline';
    progressContainer.style.display = 'block';
    results.style.display = 'none';
    errorMessage.style.display = 'none';
    processedFiles = [];

    try {
        await processPDF(currentFile);
    } catch (error) {
        console.error('Error processing PDF:', error);
        showError('Error processing PDF: ' + error.message);
    } finally {
        processBtn.disabled = false;
        processBtn.querySelector('.btn-text').style.display = 'inline';
        processBtn.querySelector('.btn-loader').style.display = 'none';
    }
});

async function processPDF(file) {
    const arrayBuffer = await file.arrayBuffer();
    const arrayBufferClone = arrayBuffer.slice(0);

    const pdfDoc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const numPages = pdfDoc.numPages;
    const pdfLibDoc = await PDFLib.PDFDocument.load(arrayBufferClone);

    updateProgress(0, `Processing ${numPages} pages...`);

    let currentEmployee = null;
    const employees = [];

    for (let pageNumber = 1; pageNumber <= numPages; pageNumber++) {
        updateProgress(((pageNumber - 1) / numPages) * 100, `Processing page ${pageNumber} of ${numPages}...`);

        const page = await pdfDoc.getPage(pageNumber);
        const analysis = await analyzePage(page, pageNumber, numPages);

        if (analysis.employeeName) {
            if (currentEmployee) {
                employees.push(currentEmployee);
            }
            currentEmployee = {
                name: analysis.employeeName,
                employeeId: analysis.employeeId,
                pageIndices: [pageNumber - 1]
            };
            console.info(`Page ${pageNumber}: new employee detected -> ${analysis.employeeName}`);
        } else if (currentEmployee) {
            currentEmployee.pageIndices.push(pageNumber - 1);
            console.info(`Page ${pageNumber}: continuation page -> ${currentEmployee.name}`);
        } else {
            console.warn(`Page ${pageNumber}: no employee identified; skipping unassigned page`);
            console.warn(`Page ${pageNumber} preview: ${analysis.preview}`);
            console.warn(`Page ${pageNumber} OCR attempted: ${analysis.ocrAttempted}`);
        }
    }

    if (currentEmployee) {
        employees.push(currentEmployee);
    }

    const usedFileNames = new Set();
    processedFiles = [];

    for (let i = 0; i < employees.length; i++) {
        updateProgress(90 + (i / Math.max(employees.length, 1)) * 10, `Building PDF ${i + 1} of ${employees.length}...`);
        processedFiles.push(await finalizeEmployeePdf(pdfLibDoc, employees[i], usedFileNames));
    }

    updateProgress(100, `Complete! ${processedFiles.length} employee PDF${processedFiles.length === 1 ? '' : 's'}`);
    displayResults();
}

const EMPLOYEE_ID_ANCHOR = /\(\s*Employee\s+I[dD]\s*:\s*([^)]+?)\s*\)/;
const NAME_STOP_WORDS = new Set([
    'llc', 'inc', 'corp', 'ltd', 'timesheet', 'employee', 'ein', 'date', 'time',
    'site', 'department', 'role', 'jobs', 'and', 'of', 'the', 'occupational',
    'health', 'safety', 'advisors', 'america', 'care', 'company', 'page'
]);

function buildLineTextFromItems(items) {
    if (!items || items.length === 0) {
        return '';
    }

    const lines = new Map();
    items.forEach(item => {
        const text = (item.str || '').trim();
        if (!text) return;

        const y = item.transform && item.transform.length >= 6 ? Math.round(item.transform[5]) : 0;
        const x = item.transform && item.transform.length >= 6 ? item.transform[4] : 0;

        if (!lines.has(y)) {
            lines.set(y, []);
        }
        lines.get(y).push({ x, text });
    });

    return Array.from(lines.keys())
        .sort((a, b) => b - a)
        .map(y => lines.get(y).sort((a, b) => a.x - b.x).map(part => part.text).join(' '))
        .join('\n');
}

function previewText(text, limit) {
    const compact = (text || '').replace(/\s+/g, ' ').trim();
    if (!compact) return '[empty text layer]';
    return compact.substring(0, limit || 180);
}

/**
 * Primary extractor: name immediately before "(Employee Id: ####)".
 * Ignores generic "Name" labels so "Site Name Middle Lake" cannot win.
 */
function extractNameFromEmployeeIdLine(text) {
    if (!text || !text.trim()) return null;

    const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
    const headerLines = lines.slice(0, 30);

    for (let i = 0; i < headerLines.length; i++) {
        const parsed = parseEmployeeIdAnchor(headerLines[i]);
        if (parsed) return parsed;

        if (i + 1 < headerLines.length) {
            const combined = parseEmployeeIdAnchor(`${headerLines[i]} ${headerLines[i + 1]}`);
            if (combined) return combined;
        }
    }

    return parseEmployeeIdAnchor(text.replace(/\s+/g, ' '));
}

function parseEmployeeIdAnchor(text) {
    if (!text) return null;
    const match = text.match(new RegExp(`^(.*?)${EMPLOYEE_ID_ANCHOR.source}`, 'i'));
    if (!match) return null;

    const name = nameFromBeforeId(match[1]);
    if (!name) return null;

    return {
        name,
        employeeId: (match[2] || '').trim()
    };
}

function nameFromBeforeId(before) {
    const raw = (before || '')
        .replace(/\bDate:.*$/i, '')
        .replace(/\bTime:.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!raw) return null;

    const tokens = raw.split(/\s+/).filter(Boolean);
    const collected = [];

    for (let i = tokens.length - 1; i >= 0; i--) {
        const token = tokens[i];
        const bare = token.replace(/^[,]+|[,]+$/g, '');
        const lower = bare.replace(/\./g, '').toLowerCase();

        if (/^\d{1,2}\/\d{1,2}/.test(bare)) {
            continue;
        }

        if (NAME_STOP_WORDS.has(lower)) {
            if (collected.length > 0) break;
            continue;
        }

        if (!/^[A-Za-z0-9][A-Za-z0-9'.\-]*$/.test(bare)) {
            if (collected.length > 0) break;
            continue;
        }

        collected.unshift(token.replace(/^[,]+/, ''));
        if (collected.length >= 8) break;
    }

    const name = collected.join(' ').replace(/\s+,/g, ',').replace(/,\s+/g, ', ').replace(/\s+/g, ' ').trim();
    return cleanEmployeeName(name);
}

function extractEmployeeName(text) {
    const parsed = extractNameFromEmployeeIdLine(text);
    return parsed ? parsed.name : null;
}

function cleanEmployeeName(name) {
    if (!name) return null;

    let cleaned = name.trim();
    if (cleaned.includes('(')) {
        cleaned = cleaned.split('(')[0].trim();
    }

    cleaned = cleaned
        .replace(/^(employee\s+timesheet|timesheet)\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();

    if (!cleaned || cleaned.length < 2) return null;
    if (/^(employee|timesheet|date|time|name|site)$/i.test(cleaned)) return null;
    if (/(health and safety|occupational health|employee id|site name)/i.test(cleaned)) return null;
    if (cleaned.split(/\s+/).length < 2) return null;

    return cleaned;
}

async function analyzePage(page, pageNumber, totalPages) {
    const textContent = await page.getTextContent();
    const lineText = buildLineTextFromItems(textContent.items);
    const joinedText = (textContent.items || []).map(item => item.str || '').join(' ');
    const pageText = `${joinedText}\n${lineText}`.trim();
    const preview = previewText(pageText);
    const hasUsefulText = (joinedText.replace(/\s+/g, ' ').trim().length >= SPARSE_TEXT_THRESHOLD);

    let parsed = extractNameFromEmployeeIdLine(pageText);
    let ocrAttempted = false;

    if (!parsed) {
        try {
            const normalizedContent = await page.getTextContent({ normalizeWhitespace: true });
            const normalizedText = normalizedContent.items.map(item => item.str || '').join(' ');
            parsed = extractNameFromEmployeeIdLine(normalizedText);
        } catch (error) {
            // Secondary extraction is best-effort.
        }
    }

    // OCR only for image-like pages with no usable text layer.
    if (!parsed && !hasUsefulText) {
        ocrAttempted = true;
        const ocrText = await extractEmployeeNameWithOCR(page, pageNumber, totalPages);
        if (ocrText) {
            parsed = extractNameFromEmployeeIdLine(ocrText) || { name: extractEmployeeName(ocrText), employeeId: '' };
            if (parsed && !parsed.name) parsed = null;
        }
        if (!parsed) {
            console.warn(`Page ${pageNumber}: name extraction failed`);
            console.warn(`Page ${pageNumber} preview: ${preview}`);
            console.warn(`Page ${pageNumber} OCR attempted: true`);
        }
    }

    return {
        employeeName: parsed ? parsed.name : null,
        employeeId: parsed ? parsed.employeeId : '',
        preview,
        ocrAttempted,
        hasUsefulText
    };
}

async function extractEmployeeNameWithOCR(page, pageNumber, totalPages) {
    if (typeof Tesseract === 'undefined') {
        console.warn('Tesseract.js is not loaded; skipping OCR fallback.');
        return null;
    }

    try {
        updateProgress(((pageNumber - 1) / totalPages) * 100, `Running OCR on page ${pageNumber}...`);
        const viewport = page.getViewport({ scale: OCR_RENDER_SCALE });
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { alpha: false });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);

        await page.render({ canvasContext: ctx, viewport }).promise;

        const cropHeight = Math.max(200, Math.floor(canvas.height * OCR_HEADER_PORTION));
        const headerCanvas = document.createElement('canvas');
        const headerCtx = headerCanvas.getContext('2d', { alpha: false });
        headerCanvas.width = canvas.width;
        headerCanvas.height = cropHeight;
        headerCtx.drawImage(canvas, 0, 0, canvas.width, cropHeight, 0, 0, canvas.width, cropHeight);

        const { data } = await Tesseract.recognize(headerCanvas, 'eng');
        return (data && data.text) ? data.text : '';
    } catch (error) {
        console.warn(`OCR failed on page ${pageNumber}:`, error);
        return null;
    }
}

function sanitizeFileName(name) {
    return name
        .replace(/[<>:"/\\|?*]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .substring(0, 100);
}

function makeUniqueFileName(employeeName, usedFileNames) {
    const base = `${sanitizeFileName(employeeName)} HVHS.pdf`;
    if (!usedFileNames.has(base.toLowerCase())) {
        usedFileNames.add(base.toLowerCase());
        return base;
    }

    let n = 2;
    let candidate;
    do {
        candidate = `${sanitizeFileName(employeeName)} (${n}) HVHS.pdf`;
        n += 1;
    } while (usedFileNames.has(candidate.toLowerCase()));

    usedFileNames.add(candidate.toLowerCase());
    return candidate;
}

async function finalizeEmployeePdf(pdfLibDoc, employee, usedFileNames) {
    const newPdf = await PDFLib.PDFDocument.create();
    const copiedPages = await newPdf.copyPages(pdfLibDoc, employee.pageIndices);
    copiedPages.forEach(page => newPdf.addPage(page));

    const pdfBytes = await newPdf.save();
    const blob = new Blob([pdfBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const fileName = makeUniqueFileName(employee.name, usedFileNames);

    return {
        name: employee.name,
        fileName,
        url,
        blob,
        pageCount: employee.pageIndices.length
    };
}

function updateProgress(percent, text) {
    progressFill.style.width = percent + '%';
    progressText.textContent = text;
}

function displayResults() {
    resultsList.innerHTML = '';

    processedFiles.forEach((file, index) => {
        const item = document.createElement('div');
        item.className = 'result-item';
        const pageLabel = file.pageCount > 1 ? ` (${file.pageCount} pages)` : '';
        item.innerHTML = `
            <span class="result-item-name">${file.name}${pageLabel}</span>
            <button class="result-item-download" onclick="downloadFile(${index})">Download</button>
        `;
        resultsList.appendChild(item);
    });

    results.style.display = 'block';
    progressContainer.style.display = 'none';
}

function downloadFile(index) {
    const file = processedFiles[index];
    const a = document.createElement('a');
    a.href = file.url;
    a.download = file.fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

downloadZipBtn.addEventListener('click', async () => {
    if (processedFiles.length === 0) return;

    downloadZipBtn.disabled = true;
    downloadZipBtn.textContent = 'Creating ZIP...';

    try {
        const zip = new JSZip();
        const folder = zip.folder('Employee Timesheets');

        processedFiles.forEach(file => {
            folder.file(file.fileName, file.blob);
        });

        const zipBlob = await zip.generateAsync({ type: 'blob' });
        const zipUrl = URL.createObjectURL(zipBlob);

        const a = document.createElement('a');
        a.href = zipUrl;
        a.download = 'Employee_Timesheets.zip';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);

        URL.revokeObjectURL(zipUrl);
    } catch (error) {
        console.error('Error creating ZIP:', error);
        showError('Error creating ZIP file: ' + error.message);
    } finally {
        downloadZipBtn.disabled = false;
        downloadZipBtn.textContent = '📦 Download All as ZIP';
    }
});

downloadAllBtn.addEventListener('click', () => {
    processedFiles.forEach((file, index) => {
        setTimeout(() => downloadFile(index), index * 200);
    });
});

resetBtn.addEventListener('click', () => {
    processedFiles.forEach(file => {
        if (file.url) {
            URL.revokeObjectURL(file.url);
        }
    });

    currentFile = null;
    processedFiles = [];
    fileInput.value = '';
    fileInfo.style.display = 'none';
    results.style.display = 'none';
    progressContainer.style.display = 'none';
    errorMessage.style.display = 'none';
});

function showError(message) {
    errorMessage.textContent = message;
    errorMessage.style.display = 'block';
    setTimeout(() => {
        errorMessage.style.display = 'none';
    }, 5000);
}

window.downloadFile = downloadFile;
