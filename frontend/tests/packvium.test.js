'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../packvium-api');
const layout = require('../packvium-layout');
const { Item } = require('../packer');

const placement = {
    id: 'stock#1', product_id: 'stock', container_id: 'bin1#1',
    original_dimensions: ['105', '91.25', '87.5'], dimensions: ['91.25', '105', '87.5'],
    position: ['91.25', '0.0000625', '0'], orientation: 'WLH', weight_g: '123.456', support_ratio: '1', top_load_g: '0'
};
const original = { L: '105', W: '91.25', H: '87.5' };
const makeItem = (...args) => new Item(...args);
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

test('unit conversions preserve the original decimal text through multiplication and subtraction', () => {
    assert.equal(layout.shiftDecimal('9.12500000000000001', 1), '91.2500000000000001');
    assert.equal(layout.shiftDecimal('6.25e-6', 1), '0.0000625');
    assert.equal(layout.shiftDecimal('-0.00000000', 1), '0');
    assert.equal(layout.subtractDecimal('21.0000001', '1.5000002'), '19.4999999');
    assert.throws(() => layout.shiftDecimal('12.2oops'));
});

test('all six canonical orientations map to the Xebet item rotations', () => {
    for (const code of ['LWH', 'LHW', 'WLH', 'WHL', 'HLW', 'HWL']) {
        const dimensions = [...code].map(letter => original[letter]);
        const item = layout.toScenePlacement({ ...placement, dimensions, orientation: code }, null, makeItem);
        const expected = [dimensions[1], dimensions[2], dimensions[0]].map(value => Number(value) / 10);
        assert.deepEqual(item.getRotatedDimensions(item.rotationType), expected, code);
    }
});

test('manual edits change only the chosen axis of an exact corner and round-trip IDs', () => {
    const item = layout.toScenePlacement(placement, { name: '货物', color: '#001122' }, makeItem);
    assert.deepEqual([item.x, item.y, item.z], [0.00000625, 0, 9.125]);
    assert.deepEqual([item.rw, item.rh, item.rd], [10.5, 8.75, 9.125]);
    assert.equal(item.name, '货物');
    assert.equal(layout.setCoordinate(item, 'y', '0.0125'), true);
    assert.equal(layout.setCoordinate(item, 'y', '0.012500'), false);
    assert.equal(layout.getCoordinate(item, 'x'), '0.00000625');
    const container = layout.toValidationContainer({ id: 'bin1#1', container_id: 'bin1' }, [item]);
    assert.deepEqual(container, { id: 'bin1#1', container_id: 'bin1', placements: [
        { id: 'stock#1', position: ['91.25', '0.0000625', '0.125'], orientation: 'WLH' }
    ] });
    assert.deepEqual(placement.position, ['91.25', '0.0000625', '0']);
});

test('replay follows the returned IDs while leaving placement data in its input order', () => {
    const placements = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    assert.deepEqual(layout.inReplayOrder(placements, { placement_ids: ['b', 'a'] }).map(x => x.id), ['b', 'a', 'c']);
    assert.deepEqual(placements.map(x => x.id), ['a', 'b', 'c']);
});

test('a queued job polls and returns its own completed result', async () => {
    const transport = async (path, opts) => path === '/api/pack' ?
        json({ job_id: 'my-job', state: 'queued' }, 202) : json({ state: 'completed', result: { status: 'best_found' } });
    const states = [];
    const result = await api.client(transport, { pollInterval: 1 }).run({}, {
        signal: new AbortController().signal, onState: state => states.push(state)
    });
    assert.deepEqual(states, ['queued', 'completed']);
    assert.deepEqual(result, { status: 'best_found' });
});

test('cancellation during job creation still stops the server job when its ID arrives', async () => {
    const controller = new AbortController();
    const calls = [];
    let releaseCreation;
    const transport = (path, options) => {
        calls.push([path, options.method]);
        return options.method === 'POST' ? new Promise(resolve => { releaseCreation = resolve; }) :
            Promise.resolve(json({ state: 'cancelled' }));
    };
    const result = api.client(transport).run({}, { signal: controller.signal });
    controller.abort();
    releaseCreation(json({ job_id: 'my-job', state: 'queued' }, 202));
    await assert.rejects(result, { state: 'cancelled' });
    assert.deepEqual(calls, [['/api/pack', 'POST'], ['/api/pack/my-job', 'DELETE']]);
});

test('a completed reply arriving after an abort never reaches the caller', async () => {
    const controller = new AbortController();
    let releasePoll;
    let signalPollStarted;
    const pollStarted = new Promise(resolve => { signalPollStarted = resolve; });
    const transport = async (path, { method }) => {
        if (method === 'POST') return json({ job_id: 'my-job', state: 'running' }, 202);
        if (method === 'DELETE') return json({ state: 'completed' });
        return new Promise(resolve => { releasePoll = resolve; signalPollStarted(); });
    };
    const result = api.client(transport, { pollInterval: 1 }).run({}, { signal: controller.signal });
    await pollStarted;
    controller.abort();
    releasePoll(json({ state: 'completed', result: { outdated: true } }));
    await assert.rejects(result, { state: 'cancel_finished' });
});

test('cancellation is unconfirmed when the delete request fails', async () => {
    const controller = new AbortController();
    const transport = async (path, { method }) => {
        if (method === 'POST') { controller.abort(); return json({ job_id: 'my-job', state: 'running' }, 202); }
        throw new TypeError('network');
    };
    await assert.rejects(api.client(transport).run({}, { signal: controller.signal }), { state: 'cancel_unconfirmed' });
});

test('a job timeout stays distinct from an HTTP request validation failure', async () => {
    const signal = new AbortController().signal;
    const timedOut = api.client(async () => json({ job_id: 'my-job', state: 'timed_out', error: { code: 'hard_timeout', message: 'Stopped' } }, 202));
    await assert.rejects(timedOut.run({}, { signal }), { state: 'timed_out', code: 'hard_timeout' });
    const invalid = api.client(async () => json({ detail: {
        code: 'invalid_request', message: '请求字段无效。', fields: [{ path: ['body', 'items', 0, 'dimensions'], message: 'precision' }]
    } }, 422));
    await assert.rejects(invalid.run({}, { signal }), { state: 'failed', code: 'invalid_request', message: /items\.0\.dimensions：precision/ });
});

test('validation sends the original request and only authoritative editable placement coordinates', async () => {
    const request = { schema_version: 1, containers: [] };
    const draft = { containers: [{ id: 'bin1#1', placements: [{ id: 'stock#1', position: placement.position, orientation: 'WLH' }] }] };
    const client = api.client(async (path, options) => {
        assert.equal(path, '/api/validate');
        assert.equal(options.method, 'POST');
        assert.deepEqual(JSON.parse(options.body), { schema_version: 1, request, layout: draft });
        return json({ valid: true });
    });
    assert.deepEqual(await client.validate(request, draft, new AbortController().signal), { valid: true });
});
