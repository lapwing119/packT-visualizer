"use strict";

// Editable copies of Xebet results; automatic playback and unrelated manual work stay separate.
const XebetEditor = (() => {
    let draft = null, manualBackup = null;
    let validationController = null, signature = null;
    const api = PackviumApi.client();
    const byId = id => document.getElementById(id);
    const available = () => !PackviumWorkbench.enabled() && autoPackedItems.length > 0;
    const copy = items => items.map(item => {
        const out = new Item(item.id,item.name,item.w,item.h,item.d,item.color,item.weight);
        out.setRotation(item.rotationType);
        out.x=item.x;out.y=item.y;out.z=item.z;
        out.sourceProductId = item.sourceProductId || inventory.filter(p=>item.id.startsWith(`auto_${p.id}_`)).sort((a,b)=>b.id.length-a.id.length)[0]?.id;
        return out;
    });
    function redraw() {
        clearRenderedBoxes();
        for (const item of placedItems) {
            const mesh=createBoxMesh(item);scene.add(mesh);renderedItemMeshes.set(item.id,mesh);
        }
        selectPlacedItemById(null);
        renderPlacedItemsListUI();checkManualPlacementCollisions();updateStats();requestRender();
    }
    function reset() {
        clearValidation();
        const restore = manualBackup !== null;
        if (restore) placedItems=manualBackup;
        draft=null;manualBackup=null;
        if (restore && activeMode==='manual') redraw();
        byId('xebet-edit-controls').hidden=true;
    }
    function beforeModeChange(mode) {
        if (activeMode==='manual' && manualBackup!==null) {
            draft=placedItems;placedItems=manualBackup;manualBackup=null;
        }
        if (mode==='manual' && available()) {
            if (!draft) draft=copy(autoPackedItems);
            manualBackup=placedItems;placedItems=draft;
        }
    }
    function refresh() {
        markChanged();
        const visible=available();
        byId('xebet-edit-controls').hidden=!visible;
        if (!visible) return;
        const editing=activeMode==='manual';
        byId('xebet-edit').hidden=editing;
        byId('xebet-edit-back').hidden=!editing;
        byId('xebet-edit-restore').disabled=draft===null;
        byId('xebet-edit-status').textContent=editing ?
            '正在编辑 Xebet 布局副本：双击物体或点击左侧列表选中，拖动箭头或使用坐标、旋转控件调整；红色提示表示碰撞、越界或支撑不足。' :
            '当前显示自动计算的原始布局。编辑副本会单独保留，不覆盖原始方案与回放。';
        if (editing) {renderPlacedItemsListUI();checkManualPlacementCollisions();}
    }
    function configure() {
        byId('xebet-validate').addEventListener('click',validate);
        byId('xebet-edit').addEventListener('click',()=>switchMode('manual'));
        byId('xebet-edit-back').addEventListener('click',()=>switchMode('auto'));
        byId('xebet-edit-restore').addEventListener('click',()=>{
            if (!available()) return;
            draft=copy(autoPackedItems);
            clearTimeout(placementUndoTimer);deletedPlacement=null;byId('placement-undo').hidden=true;
            if (activeMode==='manual') {placedItems=draft;redraw();}
            refresh();
        });
        refresh();
    }
    function currentItems() { return activeMode==='manual' ? placedItems : autoPackedItems; }
    function currentSignature() {
        return JSON.stringify([activeMode,byId('cfg-stability').checked,
            ['bin-l','bin-w','bin-h','bin-empty-weight','bin-max-weight'].map(id=>byId(id).value),
            inventory.map(i=>[i.id,i.l,i.w,i.h,i.qty,i.weight]),
            currentItems().map(i=>[i.id,i.x,i.y,i.z,i.rotationType])]);
    }
    function clearValidation() {
        validationController?.abort();validationController=null;signature=null;
        byId('xebet-validate').disabled=false;
        byId('xebet-validation-status').textContent='布局待校验（后端检查碰撞、边界、载重和当前支撑要求）';
        byId('xebet-validation-issues').replaceChildren();
        byId('xebet-validation-issues').hidden=true;
    }
    function markChanged() {
        if (!available()) return;
        const next=currentSignature();
        if (signature!==null && signature!==next) clearValidation();
        signature=next;
    }
    function buildValidation() {
        const shift=PackviumLayout.shiftDecimal;
        const cm=v=>shift(String(v),1), kg=v=>shift(String(v),3);
        const inventoryItems=inventory.filter(i=>i.qty>0);
        if (inventoryItems.length>50 || inventoryItems.reduce((n,i)=>n+i.qty,0)>300)
            throw new Error('后端校验当前最多支持50种产品、300件；不能将超限布局标记为通过。');
        const payload=PackviumLayout.subtractDecimal(kg(byId('bin-max-weight').value),kg(byId('bin-empty-weight').value));
        if (payload.startsWith('-')) throw new Error('整箱限重不得小于空箱重量。');
        const request={schema_version:1,units:{length:'mm',weight:'g'},
            containers:[{id:'xebet-bin',quantity:1,dimensions:['l','w','h'].map(a=>cm(byId('bin-'+a).value)),max_payload_g:payload}],
            items:inventoryItems.map(i=>({id:i.id,quantity:i.qty,dimensions:(i.exactDimensions||[i.l,i.w,i.h]).map(cm),weight_g:kg(i.exactWeight||i.weight)})),
            configuration:{minimum_support_ratio:byId('cfg-stability').checked?'0.5':'0',clearance_mm:'0'}};
        const counts=new Map(), names=new Map();
        const placements=currentItems().map(i=>{
            const source=i.sourceProductId || inventoryItems.filter(p=>i.id.startsWith(`auto_${p.id}_`)).sort((a,b)=>b.id.length-a.id.length)[0]?.id;
            const product=inventoryItems.find(p=>p.id===source);
            if (!product) throw new Error(`无法识别货物 ${i.name} 的原产品，请重新计算后再校验。`);
            const count=(counts.get(source)||0)+1;counts.set(source,count);
            if (count>product.qty) throw new Error(`${product.name} 已放入${count}件，超过清单数量${product.qty}件。`);
            const id=`${source}#${count}`;names.set(id,`${product.name} [${ItemLabels.label(i)}]`);
            return {id,position:[i.z,i.x,i.y].map(cm),orientation:PackviumLayout.orientations[i.rotationType]};
        });
        return {request,layout:{containers:[{id:'xebet-bin#1',container_id:'xebet-bin',placements}]},names};
    }
    async function validate() {
        if (!available() || validationController) return;
        markChanged();
        const snapshot=signature, controller=new AbortController();
        validationController=controller;byId('xebet-validate').disabled=true;
        byId('xebet-validation-status').textContent='Packvium 后端正在校验当前布局…';
        try {
            const {request,layout,names}=buildValidation();
            const report=await api.validate(request,layout,controller.signal);
            if (controller.signal.aborted || snapshot!==currentSignature()) return;
            const labels={collision:'货物碰撞',outside_container:'超出箱体边界',insufficient_support:'底部支撑不足',centre_of_gravity_unsupported:'中心投影不在支撑区域内',payload_exceeded:'超过容器载重',forbidden_rotation:'不允许的朝向'};
            const rows=report.issues.map(issue=>{
                const li=document.createElement('li');li.dataset.code=issue.code;
                li.textContent=`${labels[issue.code]||issue.code} · ${issue.placement_ids.map(id=>names.get(id)||id).join('、')} · ${issue.detail}`;
                return li;
            });
            byId('xebet-validation-issues').replaceChildren(...rows);
            byId('xebet-validation-issues').hidden=!rows.length;
            byId('xebet-validation-status').textContent=report.valid ?
                `后端校验通过 · 已检查${report.stats.packed_count}件 · 当前底部支撑要求${request.configuration.minimum_support_ratio==='0.5'?'50%':'关闭'} · 未装${report.stats.unpacked_count}件` :
                `后端校验未通过 · ${rows.length}项问题（详见下方）`;
        } catch(error) {
            if (!controller.signal.aborted && snapshot===currentSignature())
                byId('xebet-validation-status').textContent=`校验未完成：${error.message}`;
        } finally {
            if (validationController===controller) {validationController=null;byId('xebet-validate').disabled=false;}
        }
    }
    return {configure,reset,beforeModeChange,refresh,markChanged};
})();
