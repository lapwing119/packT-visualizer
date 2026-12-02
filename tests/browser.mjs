import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';

const origin = new URL(process.argv[2] || 'http://127.0.0.1:8000').origin;
const artifactDir = process.env.BROWSER_ARTIFACT_DIR;
const executablePath = [
    process.env.BROWSER_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].find(file => file && existsSync(file));
if (!executablePath) throw new Error('Set BROWSER_PATH to an installed Edge, Chrome or Chromium executable');

const selectors = {
    engine: '#packing-engine',
    run: '#run-pack-btn',
    box: '#pack-container',
    summary: '#pack-summary',
    validate: '#pack-validate',
    validation: '#pack-validation-status',
    issues: '#pack-validation-issues',
    status: '#workspace-status',
};

function report(label) {
    console.log(`PASS ${label}`);
}

async function click(page, selector) {
    await page.locator(selector).click();
}

async function setFields(page, values) {
    await page.evaluate(values => {
        for (const [selector, value] of Object.entries(values)) {
            const field = document.querySelector(selector);
            if (!field) throw new Error(`Missing input ${selector}`);
            field.value = value;
            field.dispatchEvent(new Event('input', { bubbles: true }));
            field.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }, values);
}

async function textOf(page, selector) {
    return page.$eval(selector, el => el.textContent.trim());
}

function isApiResponse(response, method, path) {
    return response.request().method() === method && new URL(response.url()).pathname === path;
}

async function waitForIdle(page) {
    await page.waitForFunction(() => !document.getElementById('run-pack-btn').disabled);
}

async function shot(page, name) {
    if (artifactDir) {
        mkdirSync(artifactDir, { recursive: true });
        await page.screenshot({ path: join(artifactDir, name), fullPage: true });
    }
}

async function openWorkbench(browser, prepareDocument) {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.setViewport({ width: 1440, height: 1000 });
    await page.setCacheEnabled(false);
    const browserErrors = [];
    const remote = [];
    const packRequests = [];
    page.on('pageerror', error => browserErrors.push(error.message));
    page.on('request', request => {
        const url = new URL(request.url());
        if (/^https?:$/.test(url.protocol) && url.origin !== origin) remote.push(url.href);
        if (url.pathname.startsWith('/api/pack')) packRequests.push(`${request.method()} ${url.pathname}`);
    });
    if (prepareDocument) await page.evaluateOnNewDocument(prepareDocument);
    const response = await page.goto(origin, { waitUntil: 'load' });
    assert.equal(response?.status(), 200);
    await page.waitForSelector('#canvas-container canvas');
    assert.deepEqual(browserErrors, []);
    return { page, browserErrors, remote, packRequests };
}

async function addProduct(page, { name, l, w, h, qty, weight, orientation }) {
    if (!await page.$eval('.product-editor', element => element.open)) await click(page, '#product-editor-title');
    await setFields(page, {
        '#item-name': name, '#item-l': l, '#item-w': w, '#item-h': h,
        '#item-qty': qty, '#item-weight': weight,
    });
    await page.$$eval('input[name="item-rotation"]', (fields, orientation) => {
        if (!fields.length) throw new Error('Rotation controls are unavailable');
        for (const field of fields) {
            field.checked = field.value === orientation;
            field.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }, orientation || null);
    await click(page, '#add-item-btn');
    assert.match(await textOf(page, '#inventory-items'), new RegExp(name));
}

async function enterPackingExample(page) {
    while (await page.$('#inventory-items .delete-item-btn')) {
        await click(page, '#inventory-items .delete-item-btn');
    }
    await setFields(page, {
        '#bin-l': '18.25', '#bin-w': '12.75', '#bin-h': '9.5', '#bin-quantity': '2',
        '#bin-empty-weight': '0', '#bin-max-weight': '2',
    });
    await addProduct(page, { name: '定向小箱', l: '10.5', w: '9.125', h: '8.75', qty: '3', weight: '0.137', orientation: 'WLH' });
    await addProduct(page, { name: '超尺寸货物', l: '30', w: '30', h: '30', qty: '1', weight: '0.2' });
}

async function solve(page) {
    const completed = page.waitForResponse(async response => {
        if (response.request().method() !== 'GET' || !new URL(response.url()).pathname.startsWith('/api/pack/')) return false;
        return response.ok() && (await response.json()).state === 'completed';
    });
    const submitted = page.waitForResponse(response => isApiResponse(response, 'POST', '/api/pack'));
    const [terminal, accepted] = await Promise.all([completed, submitted, click(page, selectors.run)]);
    await waitForIdle(page);
    const result=(await terminal.json()).result;
    if(result.solutions[0].unpacked.length) {
        await page.waitForSelector('#warning-modal',{visible:true});
        assert.match(await textOf(page,'#modal-title'),/未装入/);
        assert.equal(await page.$eval('#pack-diagnostics',e=>e.open),true);
        assert.equal(await page.$eval('#pack-unpacked-list',e=>getComputedStyle(e).color),await page.$eval('#pack-result-status',e=>getComputedStyle(e).color));
        await click(page,'#modal-close-btn');
    }
    return { request: JSON.parse(accepted.request().postData()), result };
}

function nearly(actual, expected, context) {
    assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-6, `${context}: ${actual} versus ${expected}`);
}

async function checkDisplayedGeometry(page, bin) {
    const rendered = await page.evaluate(() => ({
        container: lastBinDimensions,
        items: Object.fromEntries([...renderedItemMeshes].map(([id, mesh]) => [id, {
            center: mesh.position.toArray(),
            dimensions: ['width', 'height', 'depth'].map(key => mesh.geometry.parameters[key]),
            inScene: mesh.parent === scene,
        }])),
    }));
    const [length, width, height] = bin.dimensions.map(value => Number(value) / 10);
    for (const [key, expected] of Object.entries({ l: length, w: width, h: height })) {
        nearly(rendered.container[key], expected, `Container ${bin.id} ${key} in cm`);
    }
    assert.deepEqual(Object.keys(rendered.items).sort(), bin.placements.map(item => item.id).sort());
    for (const placement of bin.placements) {
        const [lengthPosition, widthPosition, heightPosition] = placement.position.map(value => Number(value) / 10);
        const [depth, itemWidth, itemHeight] = placement.dimensions.map(value => Number(value) / 10);
        const expectedCenter = [widthPosition + (itemWidth - width) / 2, heightPosition + itemHeight / 2 - 20, lengthPosition + (depth - length) / 2];
        const mesh = rendered.items[placement.id];
        assert.equal(mesh.inScene, true);
        for (const [axis, expected] of expectedCenter.entries()) nearly(mesh.center[axis], expected, `${placement.id} center axis ${axis}`);
        for (const [axis, expected] of [itemWidth, itemHeight, depth].entries()) nearly(mesh.dimensions[axis], expected, `${placement.id} oriented dimension axis ${axis}`);
    }
}

async function validateLayout(page) {
    const response = page.waitForResponse(response => isApiResponse(response, 'POST', '/api/validate'));
    const [validation] = await Promise.all([response, click(page, selectors.validate)]);
    assert.equal(validation.status(), 200);
    await page.waitForFunction(selector => !document.querySelector(selector).disabled, {}, selectors.validate);
    const report=await validation.json();
    if(!report.valid) {
        await page.waitForSelector('#warning-modal',{visible:true});
        assert.match(await textOf(page,'#modal-title'),/校验未通过/);
        await click(page,'#modal-close-btn');
    }
    return { request: JSON.parse(validation.request().postData()), report };
}

async function expectIssue(page, code) {
    const check = await validateLayout(page);
    assert.equal(check.report.valid, false);
    await page.waitForSelector(`${selectors.issues} [data-code="${code}"]`, { visible: true });
    await page.waitForSelector('#manual-placed-items .pack-invalid', { visible: true });
    assert.ok(await page.evaluate(() => [...renderedItemMeshes.values()].some(mesh => mesh.material.color.getHex() === 0xef4444)));
    return check;
}

async function restore(page) {
    await click(page, '#pack-restore');
    await waitForIdle(page);
}

async function openEditor(page) {
    if (await page.$eval('#pack-edit-controls', element => element.hidden)) await click(page, '#pack-edit');
}

async function dragVerticalHandle(page, distanceCm) {
    await page.$eval('#canvas-container canvas', canvas => canvas.scrollIntoView({ block: 'nearest' }));
    const drag = await page.evaluate(distanceCm => {
        const canvas = renderer.domElement;
        const rect = canvas.getBoundingClientRect();
        scene.updateMatrixWorld(true);
        const picker = transformControls._gizmo.picker.translate;
        const handle = picker.children.find(mesh => mesh.name === 'Y' && mesh.visible);
        if (!handle) return null;
        handle.geometry.computeBoundingBox();
        const bounds = handle.geometry.boundingBox;
        const center = bounds.getCenter(new THREE.Vector3());
        const raycaster = new THREE.Raycaster();
        const pixel = point => ({ x: rect.left + (1 + point.x) * rect.width / 2, y: rect.top + (1 - point.y) * rect.height / 2 });
        for (const shift of [0, -0.2, 0.2, 0.35, -0.35]) {
            const point = center.clone();
            point.y += shift * (bounds.max.y - bounds.min.y);
            point.applyMatrix4(handle.matrixWorld);
            const projected = point.clone().project(camera);
            raycaster.setFromCamera(projected, camera);
            const hit = raycaster.intersectObject(picker, true).find(entry => entry.object.visible);
            const start = pixel(projected);
            if (hit?.object !== handle || document.elementFromPoint(start.x, start.y) !== canvas) continue;
            const end = pixel(point.add(new THREE.Vector3(0, distanceCm, 0)).project(camera));
            return { start, end };
        }
        return null;
    }, distanceCm);
    assert.ok(drag, 'The vertical translation handle must be reachable on the canvas');
    await page.mouse.move(drag.start.x, drag.start.y);
    assert.equal(await page.evaluate(() => transformControls.axis), 'Y');
    await page.mouse.down();
    await page.mouse.move(drag.end.x, drag.end.y, { steps: 5 });
    await page.mouse.up();
}

async function checkSolvingAndEditing(browser) {
    const { page, browserErrors, remote, packRequests } = await openWorkbench(browser);
    try {
        assert.match(await page.$eval(selectors.engine, field => field.value), /packvium/i);
        await page.evaluate(() => {
            window.createdWorkers = 0;
            const WorkerType = window.Worker;
            window.Worker = class extends WorkerType {
                constructor(...args) { super(...args); window.createdWorkers++; }
            };
        });
        await enterPackingExample(page);
        const { request, result } = await solve(page);
        assert.equal(await page.evaluate(() => window.createdWorkers), 0);
        assert.deepEqual(request.units, { length: 'mm', weight: 'g' });
        assert.deepEqual(request.containers[0].dimensions, ['182.5', '127.5', '95']);
        assert.equal(request.containers[0].quantity, 2);
        assert.deepEqual(request.items[0].dimensions, ['105', '91.25', '87.5']);
        assert.deepEqual(request.items[0].allowed_rotations, ['WLH']);
        assert.equal(request.items[0].weight_g, '137');
        const inputCount = request.items.reduce((sum, item) => sum + item.quantity, 0);
        const solution = result.solutions[0];
        assert.equal(solution.containers.length, 2);
        assert.equal(solution.unpacked.length, 1);
        const packed = solution.containers.flatMap(bin => bin.placements);
        assert.equal(packed.length, 3);
        assert.equal(new Set([...packed, ...solution.unpacked].map(item => item.id)).size, inputCount);
        for (const item of packed) {
            assert.equal(item.orientation, 'WLH');
            assert.deepEqual(item.dimensions, ['91.25', '105', '87.5']);
        }
        if (!await page.$eval('#pack-diagnostics',e=>e.open)) await click(page, '#pack-diagnostics summary');
        await page.waitForSelector('#pack-unpacked-list [data-code]', { visible: true });
        assert.match(await textOf(page, '#pack-unpacked-list'), /超尺寸货物/);
        assert.match(await textOf(page, selectors.summary), /3/);
        await shot(page, 'packing-result.png');
        report('Packvium defaults on, input decimals and rotation survive the API, and partial results reach the browser');

        for (const [index, bin] of solution.containers.entries()) {
            await page.select(selectors.box, String(index));
            await checkDisplayedGeometry(page, bin);
        }
        const editableIndex = solution.containers.findIndex(bin => bin.placements.length === 2);
        const editable = solution.containers[editableIndex];
        await page.select(selectors.box, String(editableIndex));
        assert.match(await textOf(page, '#anim-section'), /布局回放/);
        await click(page, '#anim-prev');
        assert.match(await textOf(page, '#step-counter'), /^1\s*\/\s*2$/);
        assert.equal(await page.evaluate(() => renderedItemMeshes.size), 1);
        await click(page, '#anim-next');
        assert.match(await textOf(page, '#step-counter'), /^2\s*\/\s*2$/);
        await checkDisplayedGeometry(page, editable);
        report('Container selection and one-piece replay render the correct Three.js centers, axes and dimensions');

        await openEditor(page);
        await page.waitForFunction(()=>document.querySelectorAll('.item-instance-badge').length===0);
        assert.equal(await page.evaluate(()=>new Set(placedItems.map(i=>ItemLabels.label(i))).size),await page.evaluate(()=>placedItems.length));

        const [first, second] = editable.placements;
        await click(page, `.manual-item-row[data-item-id="${second.id}"]`);
        await setFields(page, {
            '#coord-x': String(Number(first.position[1]) / 10), '#coord-y': String(Number(first.position[2]) / 10),
            '#coord-z': String(Number(first.position[0]) / 10),
        });
        assert.match(await textOf(page, selectors.validation), /待校验/);
        await expectIssue(page, 'collision');
        await shot(page, 'packing-collision.png');

        await restore(page);
        await checkDisplayedGeometry(page, editable);
        await openEditor(page);
        await click(page, `.manual-item-row[data-item-id="${second.id}"]`);
        await setFields(page, { '#coord-x': '0.125' });
        const validEdit = await validateLayout(page);
        assert.equal(validEdit.report.valid, true);
        const edited = validEdit.report.containers.flatMap(container => container.placements).find(item => item.id === second.id);
        assert.equal(edited.position[1], '1.25');
        await click(page, '.rotation-btn[data-rot="0"]');
        await expectIssue(page, 'forbidden_rotation');
        await restore(page);
        await click(page, `.manual-item-row[data-item-id="${second.id}"]`);
        await setFields(page, { '#coord-y': '0.5' });
        await expectIssue(page, 'insufficient_support');
        await setFields(page, { '#coord-x': '23' });
        await expectIssue(page, 'outside_container');
        await restore(page);
        await click(page, `.manual-item-row[data-item-id="${second.id}"]`);
        await dragVerticalHandle(page, 0.5);
        assert.match(await textOf(page, selectors.validation), /待校验/);
        const pointerEdit = await expectIssue(page, 'insufficient_support');
        const position = pointerEdit.request.layout.containers.flatMap(bin => bin.placements).find(item => item.id === second.id).position;
        assert.ok(Number(position[2]) > 0 && Number(position[2]) <= 7.5, 'Dragging the vertical handle must move the product off the floor inside its container');
        await restore(page);
        await checkDisplayedGeometry(page, editable);
        assert.equal(packRequests.filter(request => request === 'POST /api/pack').length, 1);
        report('Native validation accepts an exact legal edit, highlights collision/rotation/support/bounds issues, and restores the original solve');
        report('Real mouse drag on the Three.js translation handle updates the exact submit position and triggers validation');

        await setFields(page, { '#bin-w': '13' });
        assert.equal(await page.evaluate(() => renderedItemMeshes.size), 0);
        assert.equal(await page.$eval('#pack-edit', element => element.hidden || element.disabled || !element.getClientRects().length), true);
        report('Changing configuration invalidates the displayed solution');
        assert.deepEqual(browserErrors, []);
        assert.deepEqual(remote, []);
        report('No uncaught exceptions or remote runtime dependencies in the main flow');
    } finally {
        await page.close();
    }
}

function installDelayedFetch() {
    const nativeFetch = window.fetch.bind(window);
    window.delayedPack = { firstJob: null, holding: false, starts: 0, cancellations: [] };
    const delay = window.delayedPack;
    window.fetch = async (input, options) => {
        const path = new URL(typeof input === 'string' ? input : input.url, window.location.origin).pathname;
        const method = options?.method || 'GET';
        if (path === '/api/pack' && method === 'POST') {
            delay.starts++;
            const response = await nativeFetch(input, options);
            if (delay.starts === 1) delay.firstJob = (await response.clone().json()).job_id;
            return response;
        }
        if (path === `/api/pack/${delay.firstJob}` && method === 'DELETE') {
            delay.cancellations.push(path);
        }
        if (path === `/api/pack/${delay.firstJob}` && method === 'GET') {
            const response = await nativeFetch(input, { ...options, signal: undefined });
            if ((await response.clone().json()).state === 'completed') {
                delay.holding = true;
                await new Promise(resolve => { delay.release = resolve; });
            }
            return response;
        }
        return nativeFetch(input, options);
    };
}

async function checkCancellationAndStaleResults(browser) {
    const { page, browserErrors } = await openWorkbench(browser, installDelayedFetch);
    try {
        await enterPackingExample(page);
        await click(page, selectors.run);
        await page.waitForFunction(() => window.delayedPack.holding);
        await page.waitForSelector('#cancel-pack-btn', { visible: true });
        assert.equal(await page.$eval(selectors.run, button => button.disabled), true);
        await page.$eval(selectors.run, button => button.click());
        assert.equal(await page.evaluate(() => window.delayedPack.starts), 1);
        await click(page, '#cancel-pack-btn');
        await page.evaluate(() => window.delayedPack.release());
        await page.waitForFunction(() => window.delayedPack.cancellations.length === 1);
        await waitForIdle(page);
        assert.match(await textOf(page, selectors.status), /取消|停止|结束/);
        assert.equal(await page.evaluate(() => renderedItemMeshes.size), 0);

        await setFields(page, { '#bin-w': '13.5', '#bin-quantity': '1' });
        await click(page, '#add-bin-btn');
        await setFields(page, { '#bin2-l': '18.75', '#bin2-w': '14.875', '#bin2-h': '9.25', '#bin2-payload': '2' });
        const newer = await solve(page);
        assert.equal(newer.request.containers[0].dimensions[1], '135');
        assert.equal(newer.request.containers[1].dimensions[1], '148.75');
        assert.deepEqual(newer.result.solutions[0].containers.map(bin => bin.dimensions[1]).sort(), ['135', '148.75']);
        const selectedBin = await page.$eval(selectors.box, field => Number(field.value));
        await checkDisplayedGeometry(page, newer.result.solutions[0].containers[selectedBin]);
        assert.deepEqual(browserErrors, []);
        report('Duplicate solve suppressed, cancellation sends DELETE, late completion is discarded, and a fresh solve succeeds');
    } finally {
        await page.close();
    }
}

function installFailureFetch() {
    const nativeFetch = window.fetch.bind(window);
    window.packFailure = 'service';
    window.fetch = async (input, options) => {
        const path = new URL(typeof input === 'string' ? input : input.url, window.location.origin).pathname;
        if (path === '/api/pack' && options?.method === 'POST') {
            if (window.packFailure === 'service') {
                const detail = { code: 'solver_unavailable', message: '测试服务暂不可用' };
                return Response.json({ detail }, { status: 503 });
            }
            if (window.packFailure === 'timeout') {
                return Response.json({ schema_version: 1, job_id: 'browser-timeout-test', state: 'queued' }, { status: 202 });
            }
        }
        if (path === '/api/pack/browser-timeout-test') {
            return Response.json({
                schema_version: 1, job_id: 'browser-timeout-test', state: 'timed_out',
                error: { code: 'worker_timeout', message: '测试求解超时' },
            });
        }
        return nativeFetch(input, options);
    };
}

async function checkFailureRecovery(browser) {
    const { page, browserErrors } = await openWorkbench(browser, installFailureFetch);
    try {
        await enterPackingExample(page);
        for (const [mode, message] of [['service', /服务.*(?:失败|不可用)|计算失败|求解失败/], ['timeout', /超时|超过.*预算|超出.*预算/]]) {
            await page.evaluate(mode => { window.packFailure = mode; }, mode);
            await click(page, selectors.run);
            await page.waitForFunction(pattern => {
                const status = document.getElementById('workspace-status').innerText;
                const warning = document.getElementById('warning-modal');
                const text = warning.getClientRects().length ? `${status} ${warning.innerText}` : status;
                return new RegExp(pattern).test(text);
            }, {}, message.source);
            await waitForIdle(page);
            assert.equal(await page.evaluate(() => renderedItemMeshes.size), 0);
            if (await page.$eval('#warning-modal', element => element.getClientRects().length > 0)) {
                await click(page, '#modal-close-btn');
            }
        }
        await page.evaluate(() => { window.packFailure = null; });
        const recovery = await solve(page);
        assert.equal(recovery.result.solutions[0].stats.packed_count, 3);
        assert.deepEqual(browserErrors, []);
        report('Injected service failure and timeout show distinct feedback, and the actual service works on retry');
    } finally {
        await page.close();
    }
}

async function checkOptionalWorker(browser) {
    const { page, browserErrors, packRequests } = await openWorkbench(browser);
    try {
        await page.evaluate(() => {
            window.createdWorkers = 0;
            const WorkerType = window.Worker;
            window.Worker = class extends WorkerType {
                constructor(...args) { super(...args); window.createdWorkers++; }
            };
        });
        const workerChoice = await page.$eval(selectors.engine, field => Array.from(field.options).find(option => /xebet|worker/i.test(option.textContent))?.value);
        assert.ok(workerChoice);
        await page.select(selectors.engine, workerChoice);
        await click(page, selectors.run);
        await page.waitForFunction(() => !document.getElementById('run-pack-btn').disabled && autoPackedItems.length > 0, { timeout: 60000 });
        assert.equal(await page.evaluate(() => Packer.validatePackingResult(autoPackedItems, 40, 50, 60).valid), true);
        assert.equal(await page.evaluate(() => autoPackedItems.length), 45);
        assert.ok(await page.evaluate(() => window.createdWorkers) > 0);
        assert.deepEqual(packRequests, []);
        assert.deepEqual(browserErrors, []);
        report('Optional Xebet engine executes real Blob Workers without Packvium API calls');
    } finally {
        await page.close();
    }
}

async function checkXebetEditing(browser) {
    const {page,browserErrors}=await openWorkbench(browser);
    try {
        await page.select('#packing-engine','xebet');
        await click(page,'#run-pack-btn');
        await page.waitForFunction(()=>!packingController && autoPackedItems.length===45,{timeout:60000});
        await page.waitForSelector('#xebet-edit',{visible:true});
        const original=await page.evaluate(()=>autoPackedItems.map(i=>({id:i.id,x:i.x,y:i.y,z:i.z,rotation:i.rotationType})));
        await click(page,'#xebet-edit');
        assert.equal(await page.evaluate(()=>activeMode),'manual');
        assert.equal(await page.evaluate(()=>renderedItemMeshes.size),45);
        await page.waitForFunction(()=>document.querySelectorAll('.item-instance-badge').length===0);
        const labelsBefore=await page.evaluate(()=>Object.fromEntries(placedItems.map(i=>[i.id,ItemLabels.label(i)])));
        assert.equal(new Set(Object.values(labelsBefore)).size,45);
        assert.equal(await page.$$eval('.manual-piece-code',els=>els.length),45);
        for(const text of Object.values(labelsBefore))assert.match(text,/^[A-Z]+-[0-9]+$/);
        await shot(page,'item-labels-edit.png');
        await page.click('#item-label-toggle');
        await page.waitForFunction(()=>document.querySelector('.item-label-layer').hidden);
        await page.click('#item-label-toggle');
        assert.equal(await page.$eval('.item-label-layer',e=>e.hidden),true);

        assert.deepEqual(await page.evaluate(()=>placedItems.map(i=>({id:i.id,x:i.x,y:i.y,z:i.z,rotation:i.rotationType}))),original);
        // A topmost item leaves its Y handle visible for a real pointer drag.
        const target=await page.evaluate(()=>{
            const item=[...placedItems].sort((a,b)=>(b.y+b.rh)-(a.y+a.rh))[0];
            selectPlacedItemById(item.id);fitCamera();requestRender();return {id:item.id,y:item.y};
        });
        await page.waitForFunction(()=>document.querySelectorAll('.item-instance-badge:not([hidden])').length===1 && !document.querySelector('.item-label-layer').hidden);
        assert.equal(await page.$eval('.item-instance-badge',e=>e.dataset.itemId),target.id);
        const other=await page.evaluate(id=>placedItems.find(i=>i.id!==id).id,target.id);
        // Clicking a list row selects exactly that piece, with no other labels visible.
        await page.evaluate(id=>document.querySelector(`[data-item-id="${id}"].manual-item-row`).click(),other);
        await page.waitForFunction(id=>document.querySelector('.item-instance-badge')?.dataset.itemId===id,{},other);
        await page.evaluate(id=>selectPlacedItemById(id),target.id);
        await new Promise(r=>setTimeout(r,200));
        await page.click('#item-label-toggle');
        await page.waitForFunction(()=>document.querySelector('.item-label-layer').hidden);
        await page.click('#item-label-toggle');
        await page.waitForFunction(()=>!document.querySelector('.item-label-layer').hidden);
        await shot(page,'item-label-selected.png');
        await dragVerticalHandle(page,-1);
        assert.notEqual(await page.evaluate(id=>placedItems.find(i=>i.id===id).y,target.id),target.y);
        assert.deepEqual(await page.evaluate(()=>Object.fromEntries(placedItems.map(i=>[i.id,ItemLabels.label(i)]))),labelsBefore);
        assert.match(await textOf(page,'#manual-status'),new RegExp(labelsBefore[target.id]));

        const editedY=await page.evaluate(id=>placedItems.find(i=>i.id===id).y,target.id);
        assert.deepEqual(await page.evaluate(()=>autoPackedItems.map(i=>({id:i.id,x:i.x,y:i.y,z:i.z,rotation:i.rotationType}))),original);
        await click(page,'#xebet-edit-back');
        assert.equal(await page.evaluate(()=>activeMode),'auto');
        await click(page,'#xebet-edit');
        assert.equal(await page.evaluate(id=>placedItems.find(i=>i.id===id).y,target.id),editedY);
        await click(page,'#xebet-edit-restore');
        await page.waitForFunction(()=>document.querySelectorAll('.item-instance-badge').length===0);
        assert.deepEqual(await page.evaluate(()=>placedItems.map(i=>({id:i.id,x:i.x,y:i.y,z:i.z,rotation:i.rotationType}))),original);
        await click(page,'#xebet-validate');
        await page.waitForFunction(()=>document.querySelector('#xebet-validation-status').textContent.includes('后端校验通过'));
        assert.match(await textOf(page,'#xebet-validation-status'),/50%/);
        await page.evaluate(()=>{
            const a=placedItems[0],b=placedItems[1];a.x=b.x;a.y=b.y;a.z=b.z;
            updateMeshPosition(renderedItemMeshes.get(a.id),a);checkManualPlacementCollisions();
        });
        assert.match(await textOf(page,'#xebet-validation-status'),/待校验/);
        await click(page,'#xebet-validate');
        await page.waitForSelector('#xebet-validation-issues [data-code="collision"]',{visible:true});
        assert.match(await textOf(page,'#xebet-validation-status'),/未通过/);
        await click(page,'#xebet-edit-restore');
        assert.match(await textOf(page,'#xebet-validation-status'),/待校验/);
        // Transport failure must never be presented as a successful validation.
        await page.setRequestInterception(true);
        const failValidation=request=>{
            if(new URL(request.url()).pathname==='/api/validate')request.abort();else request.continue();
        };
        page.on('request',failValidation);
        await click(page,'#xebet-validate');
        await page.waitForFunction(()=>document.querySelector('#xebet-validation-status').textContent.includes('校验未完成'));
        page.off('request',failValidation);await page.setRequestInterception(false);
        await click(page,'#xebet-validate');
        await page.waitForFunction(()=>document.querySelector('#xebet-validation-status').textContent.includes('后端校验通过'));
        // Editing through the original manual tab also carries the computed layout.
        await click(page,'#tab-auto');await click(page,'#tab-manual');
        assert.equal(await page.evaluate(()=>placedItems.length),45);
        await click(page,'#tab-auto');
        await page.select('#packing-engine','packvium');
        assert.equal(await page.$eval('#xebet-edit-controls',e=>e.hidden),true);
        await page.waitForFunction(()=>document.querySelector('.item-label-layer').hidden);

        assert.deepEqual(browserErrors,[]);
        report('Xebet editor: real drag, restore, tabs, backend validation, collision detection and service-failure recovery work');
    } finally { await page.close(); }
}

const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

try {
    await checkSolvingAndEditing(browser);
    await checkCancellationAndStaleResults(browser);
    await checkFailureRecovery(browser);
    await checkOptionalWorker(browser);
    await checkXebetEditing(browser);
} finally {
    await browser.close();
}
