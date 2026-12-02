'use strict';

const PackviumWorkbench = (() => {
    const byId = id => document.getElementById(id);
    const value = id => byId(id).value;
    const enabled = () => value('packing-engine') === 'packvium';
    const { shiftDecimal, subtractDecimal } = PackviumLayout;
    const unpackReasons = {
        no_compatible_container_dimensions: '尺寸超过所有可用容器',
        rotation_restricted: '允许的朝向均无法放入', payload_exceeded: '超过容器载重上限',
        no_eligible_container: '没有满足条件的容器', container_inventory_exhausted: '可用容器库存已用完',
        no_feasible_placement: '本次搜索未找到可行位置', insufficient_support: '未找到满足支撑要求的位置',
        search_exhausted: '搜索结束前未找到可行位置', exact_search_incomplete: '精确搜索未完成',
        time_limit: '达到求解时限', effort_limit: '达到搜索预算', removed: '手动移出布局'
    };
    const issueReasons = {
        collision: '货物相交或未满足间隙', outside_container: '超出容器允许范围',
        forbidden_rotation: '朝向不符合产品规则', must_be_on_floor: '货物必须落地',
        insufficient_support: '底部支撑不足', centre_of_gravity_unsupported: '重心投影未受支撑',
        non_stackable: '禁止堆叠的物品上方有货物', top_load_exceeded: '超过顶部累计载荷上限',
        payload_exceeded: '超过容器载重上限', container_inventory_exceeded: '超出容器可用数量',
        duplicate_item: '货物实例重复', unknown_item: '请求中没有此货物实例',
        unknown_container: '请求中没有此容器实例', duplicate_container: '容器实例重复'
    };
    const statusNames = {
        optimal: '已证明最优', feasible: '已获得可行布局', best_found: '当前找到的最佳布局',
        infeasible: '已证明不可行', no_solution: '未得到布局', timeout: '达到时限', time_limit: '达到时限',
        effort_limit: '达到搜索预算', complete: '搜索正常结束', error: '计算异常', proven_optimal: '已证明最优',
        proven_infeasible: '已证明不可行', not_proven: '尚无最优性证明', search_exhausted: '搜索已结束'
    };
    const describeCode = (table, code) => table[code] ? `${table[code]}（${code}）` : code || '未提供';
    const api = PackviumApi.client();
    let nextBinType = 2;
    let session = null;
    let originalManualItems = null;
    let validationController = null;

    const currentSolution = () => session?.result.solutions[session.plan];
    const currentContainer = () => currentSolution()?.containers[session.container];
    const editing = () => Boolean(session && activeMode === 'manual');
    const product = id => inventory.find(item => item.id === id);
    const newItem = (...args) => new Item(...args);

    function readExact(id, places, min, max) {
        readNumericInput(id, { min, max });
        return shiftDecimal(value(id), places);
    }

    function readItemRules() {
        if (!enabled()) return {};
        const allowed = [...document.querySelectorAll('input[name="item-rotation"]:checked')].map(i => i.value);
        const keepUpright = byId('item-keep-upright').checked;
        if (keepUpright && allowed.length && !allowed.some(code => code.endsWith('H'))) {
            throw new RangeError('保持直立时，请至少允许 LWH 或 WLH。');
        }
        return {
            keep_upright: keepUpright,
            allowed_rotations: allowed.length ? allowed : null,
            must_be_on_floor: byId('item-floor-only').checked,
            stackable: !byId('item-no-stack').checked,
            max_top_load_g: value('item-top-load') ? readExact('item-top-load', 3, 0, 100000) : null,
            minimum_support_ratio: value('item-support') ? readExact('item-support', -2, 0, 100) : null
        };
    }

    function loadItemRules(rules = {}) {
        byId('item-keep-upright').checked = Boolean(rules.keep_upright);
        byId('item-floor-only').checked = Boolean(rules.must_be_on_floor);
        byId('item-no-stack').checked = rules.stackable === false;
        byId('item-top-load').value = rules.max_top_load_g == null ? '' : shiftDecimal(rules.max_top_load_g, -3);
        byId('item-support').value = rules.minimum_support_ratio == null ? '' : shiftDecimal(rules.minimum_support_ratio, 2);
        for (const choice of document.querySelectorAll('input[name="item-rotation"]')) {
            choice.checked = rules.allowed_rotations?.includes(choice.value) || false;
        }
    }

    function requestFromInputs() {
        Cargo.validateInventory(inventory);
        const items = inventory.filter(item => item.qty > 0).map(item => ({
            id: item.id, quantity: item.qty, shape_type: 'rigid_cuboid',
            dimensions: (item.exactDimensions || [String(item.l), String(item.w), String(item.h)]).map(number => shiftDecimal(number, 1)),
            weight_g: shiftDecimal(item.exactWeight || String(item.weight), 3), ...item.packRules
        }));
        if (!items.length) throw new RangeError('请先添加至少一件产品。');
        if (items.length > 50 || items.reduce((sum, item) => sum + item.quantity, 0) > 300) {
            throw new RangeError('Packvium 每次最多处理 50 种产品、合计 300 件。');
        }
        const empty = readExact('bin-empty-weight', 3, 0, 100000);
        const gross = readExact('bin-max-weight', 3, 0, 100000);
        const payload = subtractDecimal(gross, empty);
        if (payload.startsWith('-')) throw new RangeError('整箱限重必须大于或等于空箱重量。');
        const containers = [{
            id: 'bin1', quantity: readNumericInput('bin-quantity', { min: 1, max: 40, integer: true }),
            dimensions: ['l', 'w', 'h'].map(axis => readExact('bin-' + axis, 1, 0.01, 500)), max_payload_g: payload
        }];
        for (const row of byId('extra-bins').children) {
            const { binType } = row.dataset;
            const field = key => `${binType}-${key}`;
            containers.push({
                id: binType, quantity: readNumericInput(field('qty'), { min: 1, max: 40, integer: true }),
                dimensions: ['l', 'w', 'h'].map(axis => readExact(field(axis), 1, 0.01, 500)),
                max_payload_g: value(field('payload')) ? readExact(field('payload'), 3, 0, 100000) : null
            });
        }
        if (containers.reduce((sum, bin) => sum + bin.quantity, 0) > 40) throw new RangeError('容器总数量不能超过 40 箱。');
        return { schema_version: 1, units: { length: 'mm', weight: 'g' }, items, containers, configuration: {
            minimum_support_ratio: readExact('pack-support', -2, 0, 100),
            clearance_mm: readExact('pack-clearance', 0, 0, 500), alternatives: 3,
            search_mode: value('pack-search-mode'),
            time_limit_ms: readNumericInput('pack-timeout', { min: 1, max: 10000, integer: true }), solver_profile: 'balanced'
        } };
    }

    function createBin() {
        const list = byId('extra-bins');
        if (list.children.length >= 11) return;
        const number = nextBinType++;
        const binType = 'bin' + number;
        const row = document.createElement('div');
        row.className = 'pack-extra-bin';
        row.dataset.binType = binType;
        const field = (key, label, unit, initial, attributes) => {
            const id = `${binType}-${key}`;
            return `<div class="input-field"><label for="${id}">${label}</label><div class="input-wrapper"><input id="${id}" type="number" value="${initial}" ${attributes}>${unit ? `<span class="input-unit">${unit}</span>` : ''}</div></div>`;
        };
        const dimension = (key, label, initial) => field(key, label, 'cm', initial, 'step="any" min="0.01" max="500"');
        row.innerHTML = `<div class="group-title"><span>容器规格 ${number}</span><button type="button" class="btn btn-secondary">移除</button></div>
            <div class="input-row">${dimension('l', '长度', 60)}${dimension('w', '宽度', 40)}${dimension('h', '高度', 50)}</div>
            <div class="input-row">${field('qty', '箱数', '', 1, 'min="1" max="40" step="1"')}${field('payload', '货重上限', 'kg', '', 'min="0" max="100000" step="any" placeholder="不限"')}</div>`;
        row.querySelector('button').addEventListener('click', () => {
            row.remove();
            byId('add-bin-btn').disabled = false;
            invalidateAutoLayout();
            byId('add-bin-btn').focus();
        });
        list.appendChild(row);
        byId('add-bin-btn').disabled = list.children.length >= 11;
        invalidateAutoLayout();
        row.querySelector('input').focus();
    }

    function draftFor(container) {
        if (!session.drafts.has(container.id)) {
            const items = PackviumLayout.inReplayOrder(container.placements, currentSolution().replay)
                .map(p => PackviumLayout.toScenePlacement(p, product(p.product_id), newItem));
            session.drafts.set(container.id, items);
        }
        return session.drafts.get(container.id);
    }

    function saveDraft() {
        if (editing() && currentContainer()) session.drafts.set(currentContainer().id, placedItems);
    }

    function containerView() {
        const container = currentContainer();
        if (!container) return null;
        const [l, w, h] = container.dimensions.map(number => Number(shiftDecimal(number, -1)));
        return { l, w, h, maxWeight: container.max_payload_g == null ? null : Number(shiftDecimal(container.max_payload_g, -3)) };
    }

    function options(select, values, selected) {
        select.replaceChildren(...values.map((text, index) => new Option(text, String(index))));
        select.value = values.length ? String(selected) : '';
        select.disabled = values.length <= 1;
    }

    function listRow(code, content) {
        const li = document.createElement('li');
        if (code) li.dataset.code = code;
        li.textContent = content;
        return li;
    }

    function resultUnpacked() {
        const solution = currentSolution();
        const unpacked = [...solution.unpacked];
        for (const container of solution.containers) {
            const kept = new Set(draftFor(container).map(item => item.id));
            for (const placement of container.placements) {
                if (!kept.has(placement.id)) unpacked.push({ ...placement, reason: 'removed', detail: [] });
            }
        }
        return unpacked;
    }

    function renderReport() {
        if (!session) return;
        const status = byId('pack-validation-status');
        const issues = session.report?.issues || [];
        status.textContent = session.validationError || (validationController ? '后端正在校验布局…' : session.report ?
            (session.report.valid ? '后端校验通过' : `校验未通过，共 ${issues.length} 项违规`) :
            (session.dirty ? '布局已修改，待校验' : '当前为原始求解布局'));
        const rows = issues.map(issue => {
            const labels = [issue.container_id, ...issue.placement_ids.map(id => {
                const name = product(id.split('#')[0])?.name;
                const piece=[...session.drafts.values()].flat().find(item=>item.id===id);
                return piece ? `${name||piece.name} [${ItemLabels.label(piece)}]` : name ? `${name} ${id}` : id;
            })].filter(Boolean).join(' / ');
            return listRow(issue.code, [describeCode(issueReasons, issue.code), labels, issue.detail].filter(Boolean).join(' · '));
        });
        byId('pack-validation-issues').replaceChildren(...rows);
        byId('pack-validation-issues').hidden = !rows.length;
        byId('pack-validate').disabled = Boolean(validationController);
        byId('pack-restore').disabled = !session.dirty;
    }

    function refreshOverall() {
        if (!session) return;
        const solution = currentSolution();
        const all = solution.containers.flatMap(draftFor);
        const unpacked = resultUnpacked();
        autoUnpackedItems = unpacked;
        const volume = all.reduce((sum, item) => sum + item.rw * item.rh * item.rd, 0) / 1000;
        const capacity = Number(solution.stats.capacity_volume_mm3) / 1_000_000;
        const weight = all.reduce((sum, item) => sum + item.weight, 0);
        byId('pack-summary').textContent = `${solution.containers.length} 箱 · 已装 ${all.length} 件 · 未装 ${unpacked.length} 件 · 货重 ${weight.toFixed(3)} kg · 总利用率 ${capacity ? (volume / capacity * 100).toFixed(1) + '%' : '—'} (${volume.toFixed(3)} L / ${capacity.toFixed(3)} L)`;
        byId('pack-unpacked-list').replaceChildren(...unpacked.map(item => listRow(item.reason,
            `${product(item.product_id)?.name || item.product_id} ${item.id} · ${describeCode(unpackReasons, item.reason)}${item.detail?.length ? ' · ' + item.detail.join('；') : ''}`)));
        byId('pack-unpacked-list').hidden = !unpacked.length;
        const hasProblem = unpacked.length > 0 || ['infeasible','invalid_result','time_limit'].includes(solution.status) ||
            ['time_limit','effort_limit','error'].includes(solution.termination?.code) ||
            (solution.warnings || []).some(w => !w.startsWith('增强搜索：'));
        byId('pack-diagnostics').open = hasProblem;

    }

    function writeSolutionDetails() {
        const solution = currentSolution();
        const names = session.result.solutions.map(item => `方案 ${item.rank} · ${item.stats.packed_count} 件`);
        options(byId('pack-plan'), names, session.plan);
        options(byId('pack-container'), solution.containers.map(bin => `${bin.id} · ${bin.dimensions.map(n => shiftDecimal(n, -1)).join(' × ')} cm`), session.container);
        const code = solution.termination?.code;
        const optimality = solution.optimality?.code;
        byId('pack-result-status').textContent = [describeCode(statusNames, solution.status),
            `终止 ${describeCode(statusNames, code)}`, `最优性 ${describeCode(statusNames, optimality)}`,
            `求解 ${session.result.elapsed_ms} ms`, '回放按容器和坐标排序，仅演示布局'].join(' · ');
        byId('pack-warnings').replaceChildren(...(solution.warnings || []).map(warning => listRow(null, warning)));
        byId('pack-warnings').hidden = !solution.warnings?.length;
    }

    function renderScene() {
        if (!session) return;
        stopAnimation();
        clearRenderedBoxes();
        const container = currentContainer();
        const items = container ? draftFor(container) : [];
        autoPackedItems = items;
        autoUnpackedItems = resultUnpacked();
        animationStep = items.length;
        byId('anim-timeline').max = items.length;
        byId('anim-section').style.display = activeMode === 'auto' && items.length ? 'block' : 'none';
        updateStepUI();
        updateContainer3D();
        fitCamera();
        if (editing()) {
            if (!originalManualItems) originalManualItems = placedItems;
            placedItems = items;
            for (const item of items) {
                const mesh = createBoxMesh(item);
                scene.add(mesh);
                renderedItemMeshes.set(item.id, mesh);
            }
            selectPlacedItemById(null);
        } else {
            showStep(animationStep);
        }
        byId('pack-results').hidden = false;
        byId('pack-edit').hidden = activeMode === 'manual' || !container;
        byId('pack-edit-controls').hidden = !session.visitedEditor || !container;
        byId('pack-coordinates').hidden = !editing();
        clearTimeout(placementUndoTimer);
        deletedPlacement = null;
        byId('placement-undo').hidden = true;
        writeSolutionDetails();
        refreshOverall();
        renderReport();
        updateStats();
    }

    function handleMode() {
        if (!session) return false;
        if (activeMode === 'manual') session.visitedEditor = true;
        renderScene();
        setWorkspaceStatus(activeMode === 'manual' ? '编辑 Packvium 布局' : '查看 Packvium 布局与回放');
        return true;
    }

    function abortValidation() {
        validationController?.abort();
        validationController = null;
    }

    function invalidate() {
        const hadResult = Boolean(session);
        abortValidation();
        session = null;
        byId('pack-results').hidden = true;
        byId('pack-coordinates').hidden = true;
        if (originalManualItems) {
            placedItems = originalManualItems;
            originalManualItems = null;
            if (activeMode === 'manual') {
                clearRenderedBoxes();
                updateContainer3D();
                for (const item of placedItems) {
                    const mesh = createBoxMesh(item);
                    scene.add(mesh);
                    renderedItemMeshes.set(item.id, mesh);
                }
                selectPlacedItemById(null);
                renderInventoryUI();
            }
        }
        if (hadResult && activeMode === 'auto' && ['l', 'w', 'h'].every(axis => {
            const input = value('bin-' + axis);
            return input && Number(input) >= 0.01 && Number(input) <= 500;
        })) updateContainer3D();
    }

    function changeDraft() {
        if (!editing()) return;
        saveDraft();
        abortValidation();
        session.dirty = true;
        session.report = null;
        session.validationError = null;
        for (const item of [...session.drafts.values()].flat()) {
            item.pack.supportRatio = null;
            item.pack.topLoad = null;
        }
        renderReport();
        refreshOverall();
    }

    function highlightValidation(items = placedItems) {
        if (!session) return false;
        if (!editing() && !session.report) return false;
        const { w, h, l } = lastBinDimensions;
        const invalid = new Set();
        const report = session.report;
        for (const issue of report?.issues || []) {
            for (const id of issue.placement_ids) invalid.add(id);
        }
        if (!report && session.dirty && editing()) {
            const quick = Packer.validatePackingResult(placedItems, w, h, l, false);
            for (const issue of quick.errors) {
                for (const item of [issue.item, issue.itemA, issue.itemB].filter(Boolean)) invalid.add(item.id);
            }
        }
        for (const item of items) updatePlacedBoxVisual(item, invalid.has(item.id));
        for (const row of document.querySelectorAll('.manual-item-row')) row.classList.toggle('pack-invalid', invalid.has(row.dataset.itemId));
        const banner = byId('collision-alert');
        banner.querySelector('.alert-banner-text').textContent = report ? '后端校验发现违规，详见校验结果' : '界面提示：可能存在碰撞或越界，等待后端校验';
        banner.style.display = items.some(item => invalid.has(item.id)) ? 'flex' : 'none';
        return true;
    }

    async function validate() {
        if (!session || validationController) return;
        const selected = session;
        saveDraft();
        const containers = currentSolution().containers.map(bin => PackviumLayout.toValidationContainer(bin, draftFor(bin)));
        const controller = new AbortController();
        validationController = controller;
        session.validationError = null;
        renderReport();
        try {
            const result = await api.validate(session.request, { containers }, controller.signal);
            if (session !== selected || controller.signal.aborted) return;
            session.report = result;
            const actual = new Map(result.containers.flatMap(bin => bin.placements).map(item => [item.id, item]));
            for (const item of [...session.drafts.values()].flat()) {
                item.pack.supportRatio = actual.get(item.id)?.support_ratio ?? null;
                item.pack.topLoad = actual.get(item.id)?.top_load_g ?? null;
            }
            if (editing() && selectedPlacedItem) selectPlacedItemById(selectedPlacedItem.id);
            highlightValidation(editing() ? placedItems : autoPackedItems.slice(0, animationStep));
            if (!result.valid) {
                byId('pack-diagnostics').open = true;
                showWarningModal('error','布局校验未通过',`当前布局有 ${result.issues.length} 项问题。`,
                    '请查看右侧校验明细，调整标红货物后重新校验。',
                    result.issues.slice(0,10).map(issue=>`<li>${escapeHtml(describeCode(issueReasons,issue.code))} · ${escapeHtml(issue.placement_ids.join('、'))}</li>`).join(''));
            }

        } catch (error) {
            if (session === selected && !controller.signal.aborted) {
                session.validationError = `校验未完成：${error.message}`;
                byId('pack-diagnostics').open = true;
                showWarningModal('error','布局校验未完成',error.message,'请确认后端服务正常后重试。');
            }
        } finally {
            if (validationController === controller) {
                validationController = null;
                renderReport();
            }
        }
    }

    function restore() {
        if (!session) return;
        abortValidation();
        Object.assign(session, { dirty: false, report: null, validationError: null, drafts: new Map() });
        renderScene();
        setWorkspaceStatus('已恢复原始求解布局');
    }

    async function calculate() {
        if (packingController || activeMode !== 'auto') return;
        let request;
        try { request = requestFromInputs(); }
        catch (error) { showWarningModal('error', '装箱参数无效', error.message); return; }
        stopAnimation();
        const controller = new AbortController();
        packingController = controller;
        const button = byId('run-pack-btn');
        button.disabled = true;
        button.setAttribute('aria-busy', 'true');
        const loadingTrack = byId('loading-progress').parentElement;
        loadingTrack.removeAttribute('aria-valuenow');
        loadingTrack.classList.add('pack-indeterminate');
        setWorkspaceStatus('正在提交 Packvium 作业');
        byId('loading-description').textContent = '正在提交 Packvium 作业…';
        const timer = setTimeout(() => { if (!controller.signal.aborted) openOverlay('loading-modal'); }, 150);
        try {
            const result = await api.run(request, { signal: controller.signal, onState(state) {
                byId('loading-description').textContent = state === 'queued' ? '等待空闲求解进程…' : 'Packvium 正在搜索可行布局…';
            } });
            if (controller.signal.aborted || packingController !== controller || !enabled() || activeMode !== 'auto') return;
            abortValidation();
            session = { request, result, plan: 0, container: 0, drafts: new Map(), planStates: new Map(), dirty: false, report: null, visitedEditor: false };
            renderScene();
            const solution = currentSolution();
            const code = solution.termination?.code;
            const limit = ['time_limit', 'effort_limit'].includes(code) ? ' · 已达到预算，保留当前布局' : '';
            setWorkspaceStatus(`Packvium 求解完成 · 已装 ${solution.stats.packed_count} 件 · 未装 ${solution.stats.unpacked_count} 件${limit}`);
            if (solution.unpacked.length || limit || ['infeasible','invalid_result'].includes(solution.status)) {
                clearTimeout(timer);
                closeOverlay('loading-modal');
                const grouped = new Map();
                for (const item of solution.unpacked) {
                    const name = product(item.product_id)?.name || item.product_id;
                    const key = name + ' · ' + describeCode(unpackReasons,item.reason);
                    grouped.set(key,(grouped.get(key)||0)+1);
                }
                const list = [...grouped].map(([key,count])=>`<li>${escapeHtml(key)} × ${count} 件</li>`).join('');
                showWarningModal('warning', solution.unpacked.length ? '部分货物未装入' : '求解达到预算',
                    `本次已装 ${solution.stats.packed_count} 件，未装 ${solution.stats.unpacked_count} 件。${limit ? '搜索达到预算，已保留当前结果。' : ''}`,
                    '右侧“求解状态与未装明细”已自动展开。未找到位置不等于已证明无法装入。',list);
            }

        } catch (error) {
            if (packingController !== controller || controller.invalidated || !enabled() || activeMode !== 'auto') return;
            closeOverlay('loading-modal');
            const states = { cancelled: '计算已取消', cancel_finished: '取消等待，服务端求解已结束', cancel_unconfirmed: '已取消本次等待，未收到服务端停止确认', timed_out: '求解超时，未得到可显示的布局' };
            if (states[error.state]) {
                setWorkspaceStatus(states[error.state]);
                if (error.state === 'timed_out') {
                    clearTimeout(timer);
                    byId('pack-diagnostics').open = true;
                    showWarningModal('error','Packvium 求解超时',states[error.state],'请检查数据规模或调整求解时限后重试。');
                }
            }
            else {
                clearTimeout(timer);
                byId('pack-diagnostics').open = true;
                setWorkspaceStatus('Packvium 求解失败');
                showWarningModal('error', '求解未完成', error.message, error.code);
            }
        } finally {
            clearTimeout(timer);
            if (packingController === controller) {
                packingController = null;
                closeOverlay('loading-modal');
                loadingTrack.classList.remove('pack-indeterminate');
                button.disabled = !renderer;
                button.removeAttribute('aria-busy');
            }
        }
    }

    function setEngineControls() {
        const legacy = !enabled();
        document.body.dataset.packingEngine = legacy ? 'xebet' : 'packvium';
        for (const id of ['legacy-settings', 'calc-qty-btn', 'alternative-pack-btn', 'packing-comparison']) byId(id).hidden = !legacy;
        for (const id of ['pack-container-fields', 'pack-settings', 'pack-product-rules']) byId(id).hidden = legacy;
        byId('replay-label').textContent = '布局回放';
        renderInventoryUI();
    }

    function configure() {
        byId('pack-search-mode').addEventListener('change', () => {
            if (value('pack-search-mode') === 'enhanced') byId('pack-timeout').value = '10000';
            invalidateAutoLayout();
        });
        byId('packing-engine').addEventListener('change', () => { invalidateAutoLayout(); setEngineControls(); updateContainer3D(); });
        byId('add-bin-btn').addEventListener('click', createBin);
        for (const id of ['bin-l', 'bin-w', 'bin-h', 'bin-empty-weight', 'bin-max-weight', 'bin-quantity', 'extra-bins', 'pack-settings']) {
            byId(id).addEventListener('input', () => { if (enabled()) invalidateAutoLayout(); });
        }
        byId('pack-plan').addEventListener('change', event => {
            if (!session) return;
            saveDraft();
            abortValidation();
            const { container, drafts, dirty, report, validationError } = session;
            session.planStates.set(session.plan, { container, drafts, dirty, report, validationError });
            const plan = Number(event.target.value);
            const state = session.planStates.get(plan) || { container: 0, drafts: new Map(), dirty: false, report: null, validationError: null };
            Object.assign(session, { plan, ...state });
            renderScene();
        });
        byId('pack-container').addEventListener('change', event => {
            if (!session) return;
            saveDraft();
            session.container = Number(event.target.value);
            renderScene();
        });
        byId('pack-edit').addEventListener('click', () => switchMode('manual'));
        byId('pack-validate').addEventListener('click', validate);
        byId('pack-restore').addEventListener('click', restore);
        setEngineControls();
    }

    return { configure, enabled, editing, invalidate, calculate, containerView, handleMode, changeDraft, highlightValidation,
        readItemRules, loadItemRules, abortValidation, hasResult: () => Boolean(session) };
})();
