"use strict";

// Session-stable product code and piece ordinal. Never derive labels from list positions.
const ItemLabels = (() => {
    const products=new Map(), assigned=new Map(), counters=new Map();
    let layer=null, toggle=null, leaders=null;
    const badges=new Map();
    function letters(n) {let s=''; do{s=String.fromCharCode(65+n%26)+s;n=Math.floor(n/26)-1;}while(n>=0);return s;}
    function productKey(item) {
        return item.pack?.productId || item.sourceProductId ||
            inventory.filter(p=>item.id.startsWith(`auto_${p.id}_`)).sort((a,b)=>b.id.length-a.id.length)[0]?.id ||
            `manual:${item.name}:${item.w}:${item.h}:${item.d}`;
    }
    function label(item) {
        for(const p of inventory) if(!products.has(p.id)) products.set(p.id,letters(products.size));
        const key=productKey(item), identity=key+':'+item.id;
        if(assigned.has(identity))return assigned.get(identity);
        if(!products.has(key))products.set(key,letters(products.size));
        const match=item.id.startsWith('auto_') ? /_(\d+)$/.exec(item.id) : /#([1-9]\d*)$/.exec(item.id);
        const ordinal=match ? Number(match[1])+(item.id.startsWith('auto_')?1:0) :
            Math.max(counters.get(key)||0,inventory.find(p=>p.id===key)?.qty||0)+1;
        counters.set(key,Math.max(counters.get(key)||0,ordinal));
        const text=products.get(key)+'-'+String(ordinal).padStart(2,'0');
        assigned.set(identity,text);return text;
    }
    function update() {
        const control=document.getElementById('item-label-control');
        if(!control)return;
        control.hidden=activeMode!=='manual';
        if(!layer){
            layer=document.createElement('div');layer.className='item-label-layer';layer.setAttribute('aria-hidden','true');
            document.getElementById('canvas-container').appendChild(layer);
            leaders=document.createElementNS('http://www.w3.org/2000/svg','svg');
            leaders.style.cssText='position:absolute;inset:0;width:100%;height:100%;overflow:visible';
            layer.appendChild(leaders);
            toggle=document.getElementById('item-label-toggle');
            toggle.addEventListener('change',requestRender);
        }
        layer.hidden=activeMode!=='manual'||!toggle.checked||!selectedPlacedItem;
        const live=new Set(selectedPlacedItem && renderedItemMeshes.has(selectedPlacedItem.id) ? [selectedPlacedItem.id] : []);
        for(const[id,badge]of badges)if(!live.has(id)){badge.remove();badges.delete(id);}
        if(layer.hidden||!camera||!renderer)return;
        const rect=renderer.domElement.getBoundingClientRect(),occupied=[];
        leaders.replaceChildren();
        const entries=[...renderedItemMeshes.entries()].filter(([id])=>id===selectedPlacedItem?.id);
        for(const[id,mesh]of entries){
            const item=placedItems.find(i=>i.id===id);if(!item)continue;
            let badge=badges.get(id);
            if(!badge){badge=document.createElement('span');badge.className='item-instance-badge';badge.dataset.itemId=id;layer.appendChild(badge);badges.set(id,badge);}
            badge.textContent=label(item);
            badge.classList.toggle('selected',id===selectedPlacedItem?.id);
            badge.style.borderColor=item.color;
            const point=mesh.getWorldPosition(new THREE.Vector3()).project(camera);
            if(point.z<-1||point.z>1||Math.abs(point.x)>1||Math.abs(point.y)>1){badge.hidden=true;continue;}
            badge.hidden=false;
            const x=(point.x+1)*rect.width/2,y=(1-point.y)*rect.height/2;
            let bx=x,by=y,found=false;
            // Screen-space displacement keeps every badge readable; a leader retains its anchor.
            for(let ring=0;ring<=12&&!found;ring++)for(let row=-ring;row<=ring&&!found;row++)for(let col=-ring;col<=ring;col++){
                if(Math.max(Math.abs(row),Math.abs(col))!==ring)continue;
                const tx=x+col*48,ty=y+row*24;
                if(tx<26||tx>rect.width-26||ty<14||ty>rect.height-14)continue;
                if(occupied.some(p=>Math.abs(p.x-tx)<47&&Math.abs(p.y-ty)<23))continue;
                bx=tx;by=ty;found=true;break;
            }
            occupied.push({x:bx,y:by});
            badge.style.left=bx+'px';badge.style.top=by+'px';
            if(Math.abs(bx-x)+Math.abs(by-y)>8){
                const line=document.createElementNS('http://www.w3.org/2000/svg','line');
                for(const[k,v]of Object.entries({x1:x,y1:y,x2:bx,y2:by,stroke:item.color,'stroke-width':1.25,'stroke-opacity':.8}))line.setAttribute(k,String(v));
                leaders.appendChild(line);
            }
        }
    }
    return {label,update};
})();
