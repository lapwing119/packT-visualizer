'use strict';

const PackviumLayout = (() => {
    const axes = { x: 1, y: 2, z: 0 };
    // Packvium orientation letters describe the output positions of input L/W/H.
    const orientations = ['LWH', 'HWL', 'LHW', 'WHL', 'HLW', 'WLH'];

    function shiftDecimal(raw, places = 0) {
        const value = String(raw).trim();
        const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value);
        if (!match || (!match[2] && !match[3]) || value.length > 64) throw new RangeError('请输入有效的十进制数');
        const exponent = Number(match[4] || '0');
        if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 24) throw new RangeError('数值超出允许范围');
        const digits = match[2] + (match[3] || '');
        const point = match[2].length + exponent + places;
        const integer = (point <= 0 ? '0' : digits.slice(0, point).padEnd(point, '0')).replace(/^0+(?=\d)/, '');
        const fraction = (point < 0 ? '0'.repeat(-point) + digits : digits.slice(point)).replace(/0+$/, '');
        const magnitude = integer + (fraction ? '.' + fraction : '');
        return magnitude !== '0' && match[1] === '-' ? '-' + magnitude : magnitude;
    }

    function subtractDecimal(left, right) {
        const [leftWhole, leftFraction = ''] = shiftDecimal(left).split('.');
        const [rightWhole, rightFraction = ''] = shiftDecimal(right).split('.');
        const scale = Math.max(leftFraction.length, rightFraction.length);
        const difference = BigInt(leftWhole + leftFraction.padEnd(scale, '0')) -
            BigInt(rightWhole + rightFraction.padEnd(scale, '0'));
        return shiftDecimal(difference, -scale);
    }

    function toScenePlacement(placement, product, createItem) {
        const [length, width, height] = placement.original_dimensions.map(value => Number(shiftDecimal(value, -1)));
        const item = createItem(placement.id, product?.name || placement.product_id, width, height, length,
            product?.color || '#6366f1', Number(shiftDecimal(placement.weight_g, -3)));
        const orientation = orientations.indexOf(placement.orientation);
        if (orientation === -1) throw new Error('不支持的朝向编码：' + placement.orientation);
        item.setRotation(orientation);
        [item.rd, item.rw, item.rh] = placement.dimensions.map(value => Number(shiftDecimal(value, -1)));
        for (const [axis, index] of Object.entries(axes)) item[axis] = Number(shiftDecimal(placement.position[index], -1));
        item.pack = {
            productId: placement.product_id,
            position: [...placement.position],
            supportRatio: placement.support_ratio,
            topLoad: placement.top_load_g
        };
        return item;
    }

    function setCoordinate(item, axis, rawCm) {
        const value = shiftDecimal(rawCm, 1);
        if (item.pack.position[axes[axis]] === value) return false;
        item.pack.position[axes[axis]] = value;
        item[axis] = Number(shiftDecimal(value, -1));
        return true;
    }

    function getCoordinate(item, axis) {
        return shiftDecimal(item.pack.position[axes[axis]], -1);
    }

    function toValidationContainer(container, placements) {
        return {
            id: container.id,
            container_id: container.container_id,
            placements: placements.map(item => ({
                id: item.id,
                position: [...item.pack.position],
                orientation: orientations[item.rotationType]
            }))
        };
    }

    function inReplayOrder(placements, replay) {
        const order = new Map((replay?.placement_ids || []).map((id, index) => [id, index]));
        return [...placements].sort((left, right) => (order.get(left.id) ?? Infinity) - (order.get(right.id) ?? Infinity));
    }

    return { shiftDecimal, subtractDecimal, toScenePlacement, setCoordinate, getCoordinate, toValidationContainer, inReplayOrder, orientations };
})();

if (typeof module !== 'undefined') module.exports = PackviumLayout;
