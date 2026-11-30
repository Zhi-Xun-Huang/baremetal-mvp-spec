"""Pure, narrow deactivation planning. No command runner or device access.

Only supported unmounted, unopened LVM maps fully backed by explicitly selected
local physical disks may be deactivated. No metadata removal, force, global
VG operation, crypt/multipath/RAID/imported-pool teardown is inferred.
"""
import re
from .core import digest, require


def device_path(value):
    return (isinstance(value, str) and re.fullmatch(r'/dev/(?:[A-Za-z0-9_.+-]+|mapper/[A-Za-z0-9_.+-]+)', value)
            and all(part not in ('.', '..') for part in value.split('/')))


def devno(value):
    return isinstance(value, str) and re.fullmatch(r'(?:0|[1-9][0-9]*):(?:0|[1-9][0-9]*)', value)


LVM_DM_UUID_RE = re.compile(r'^LVM-([A-Za-z0-9]{32})[A-Za-z0-9]{32}(?:-(?:tmeta|tdata|tpool|pool))?$')
SUPPORTED_LVM_TARGETS = ('linear', 'striped', 'thin-pool', 'thin')


def is_supported_lvm_uuid(value):
    return isinstance(value, str) and LVM_DM_UUID_RE.fullmatch(value) is not None


def parse_lvm_dm_table(lines, size_bytes, rows_by_majmin):
    invalid = 'UNSUPPORTED_DM_TABLE'
    bounds = 'DM_TABLE_EXTENT_OUT_OF_BOUNDS'
    require(isinstance(lines, list) and lines and all(isinstance(line, str) for line in lines)
            and type(size_bytes) is int and size_bytes > 0 and isinstance(rows_by_majmin, dict), invalid)
    deps, targets = set(), set()
    end = 0

    def dependency(dev):
        require(devno(dev), invalid)
        row = rows_by_majmin.get(dev)
        require(isinstance(row, dict), bounds)
        deps.add(dev)
        return row

    def extent(dev, offset, length):
        require(offset.isdecimal(), invalid)
        capacity = dependency(dev).get('size_bytes')
        require(type(capacity) is int and (int(offset) + length) * 512 <= capacity, bounds)

    for line in lines:
        parts = line.split()
        require(len(parts) >= 4 and parts[0].isdecimal() and parts[1].isdecimal(), invalid)
        start, size, target = int(parts[0]), int(parts[1]), parts[2]
        require(start == end and size > 0, 'DM_TABLE_HOLE_OR_OVERLAP')
        require(target in SUPPORTED_LVM_TARGETS, invalid)
        if target == 'linear':
            require(len(parts) == 5, invalid)
            extent(parts[3], parts[4], size)
        elif target == 'striped':
            require(len(parts) >= 7 and parts[3].isdecimal() and parts[4].isdecimal(), invalid)
            stripes, chunk = int(parts[3]), int(parts[4])
            require(stripes >= 1 and chunk > 0 and len(parts) == 5 + 2 * stripes and size % stripes == 0, invalid)
            for i in range(5, len(parts), 2):
                extent(parts[i], parts[i+1], size // stripes)
        elif target == 'thin-pool':
            require(len(parts) >= 6 and devno(parts[3]) and devno(parts[4]) and parts[3] != parts[4]
                    and parts[5].isdecimal() and int(parts[5]) > 0, invalid)
            for dev in parts[3:5]:
                require(dependency(dev).get('kind') == 'lvm', bounds)
        else:
            require(len(parts) in (5, 6) and parts[4].isdecimal(), invalid)
            require(dependency(parts[3]).get('kind') == 'lvm', bounds)
            if len(parts) == 6:
                dependency(parts[5])
        targets.add(target)
        end += size
    require(end * 512 == size_bytes, 'DM_TABLE_SIZE_MISMATCH')
    return {'targets': sorted(targets), 'table_deps': sorted(deps)}


def plan_teardown(snapshot, target_paths):
    require(isinstance(snapshot, dict), 'INVALID_USAGE_SNAPSHOT')
    require(snapshot.get('swap_active') is False, 'ACTIVE_OR_UNKNOWN_SWAP')
    require(snapshot.get('active_workloads') == [], 'ACTIVE_STORAGE_WORKLOAD')
    require(snapshot.get('imported_pools') == [], 'IMPORTED_OR_UNKNOWN_POOL')
    require(isinstance(snapshot.get('open_devices'), list)
            and all(devno(v) for v in snapshot['open_devices']), 'OPEN_DEVICES_UNKNOWN')
    rows = snapshot.get('devices')
    require(isinstance(rows, list) and bool(rows), 'DEVICE_GRAPH_UNKNOWN')
    require(isinstance(target_paths, list) and bool(target_paths)
            and all(device_path(p) for p in target_paths)
            and len(set(target_paths)) == len(target_paths), 'INVALID_TARGETS')
    devices = {}
    for row in rows:
        require(isinstance(row, dict) and isinstance(row.get('kname'), str)
                and re.fullmatch(r'[A-Za-z0-9_.+-]+', row['kname']), 'INVALID_GRAPH_NODE')
        require(row['kname'] not in devices, 'DUPLICATE_GRAPH_NODE')
        require(isinstance(row.get('parents'), list) and isinstance(row.get('holders'), list)
                and isinstance(row.get('mountpoints'), list), 'INCOMPLETE_GRAPH_NODE')
        require(device_path(row.get('path')) and devno(row.get('majmin')), 'INVALID_GRAPH_IDENTITY')
        for field in ('parents', 'holders'):
            require(all(isinstance(n, str) and re.fullmatch(r'[A-Za-z0-9_.+-]+', n) for n in row[field])
                    and len(set(row[field])) == len(row[field]), 'INVALID_GRAPH_EDGE')
        require(all(isinstance(m, str) and bool(m) for m in row['mountpoints']), 'MOUNTPOINT_STATE_UNKNOWN')
        if row.get('kind') == 'part':
            require(len(row['parents']) == 1, 'UNKNOWN_PARTITION_PARENT')
        elif row.get('kind') != 'disk' and not row['parents']:
            require(row.get('kind') in ('loop', 'ram', 'zram', 'rom'), 'ORPHAN_STORAGE_STACK')
        devices[row['kname']] = row
    require(len({r.get('path') for r in rows}) == len(rows)
            and len({r.get('majmin') for r in rows}) == len(rows), 'AMBIGUOUS_DEVICE_GRAPH')
    targets = {k for k, d in devices.items() if d.get('path') in target_paths and d.get('kind') == 'disk'}
    require(len(targets) == len(target_paths), 'TARGET_NOT_PHYSICAL_DISK')
    cache, visiting = {}, set()
    def roots(name):
        require(name in devices, 'MISSING_DEPENDENCY')
        require(name not in visiting, 'DEPENDENCY_CYCLE')
        if name in cache:
            return cache[name]
        visiting.add(name)
        row = devices[name]
        if row.get('kind') == 'disk':
            require(not row['parents'], 'PHYSICAL_DISK_HAS_PARENT')
            result = {name}
        elif row['parents']:
            result = set().union(*(roots(p) for p in row['parents']))
        else:
            result = {name}  # Unrelated RAM/loop devices are not implicit targets.
        visiting.remove(name)
        cache[name] = result
        return result
    related = {k for k in devices if roots(k) & targets}
    maps, used_vgs = {}, set()
    for name in sorted(related):
        row = devices[name]
        require(roots(name) <= targets, 'CROSS_SCOPE_DEPENDENCY')
        require(not any(row['mountpoints']), 'MOUNTED_TARGET_OR_DESCENDANT')
        require(row.get('majmin') not in snapshot['open_devices'], 'DEVICE_OPEN_BY_PROCESS')
        require(row.get('kind') in ('disk', 'part', 'lvm'), 'UNSUPPORTED_ACTIVE_STACK')
        require(all(h in related for h in row['holders']), 'UNKNOWN_OR_CROSS_SCOPE_HOLDER')
        if row['kind'] == 'part':
            require(len(row['parents']) == 1 and devices[row['parents'][0]]['kind'] == 'disk',
                    'UNKNOWN_PARTITION_PARENT')
        if row['kind'] != 'lvm':
            continue
        dm = row.get('dm')
        require(isinstance(dm, dict) and type(dm.get('open_count')) is int
                and dm['open_count'] == sum(devices[h]['kind'] == 'lvm' for h in row['holders']),
                'DM_OPEN_OR_UNKNOWN')
        require(isinstance(dm.get('name'), str)
                and re.fullmatch(r'[A-Za-z0-9_+][A-Za-z0-9_.+-]*', dm['name']), 'UNSAFE_DM_NAME')
        require(is_supported_lvm_uuid(dm.get('uuid')),
                'NOT_A_SIMPLE_LVM_MAP')
        require(isinstance(dm.get('targets'), list) and bool(dm['targets'])
                and all(t in SUPPORTED_LVM_TARGETS for t in dm['targets']), 'UNSUPPORTED_DM_TARGET')
        require(set(dm.get('table_deps', [])) == {devices[p]['majmin'] for p in row['parents']},
                'DM_TABLE_DEPENDENCY_MISMATCH')
        vg = row.get('vg_uuid')
        require(isinstance(vg, str) and re.fullmatch(r'[A-Za-z0-9-]+', vg)
                and len(vg.replace('-', '')) == 32
                and dm['uuid'][4:36] == vg.replace('-', ''), 'VG_IDENTITY_MISMATCH')
        used_vgs.add(vg)
        maps[name] = row
    # Kernel holders must be exactly represented; no invisible DM/md consumer.
    for name in related:
        actual = set(devices[name]['holders'])
        expected = {k for k in related if devices[k]['kind'] != 'part' and name in devices[k]['parents']}
        require(actual == expected, 'HOLDER_GRAPH_MISMATCH')
    vgs = snapshot.get('vgs')
    require(isinstance(vgs, list), 'VG_METADATA_UNKNOWN')
    for vg_id in used_vgs:
        found = [v for v in vgs if v.get('uuid') == vg_id]
        require(len(found) == 1, 'VG_METADATA_MISSING_OR_DUPLICATE')
        vg = found[0]
        paths = vg.get('pv_paths')
        require(isinstance(paths, list) and bool(paths) and all(device_path(p) for p in paths)
                and len(paths) == len(set(paths))
                and type(vg.get('pv_count')) is int and vg['pv_count'] == len(paths)
                and type(vg.get('missing_count')) is int and vg['missing_count'] == 0,
                'VG_INCOMPLETE_OR_MISSING_PV')
        allowed = {devices[n]['path'] for n in related if devices[n]['kind'] in ('disk', 'part')}
        require(set(paths) <= allowed, 'VG_PV_OUTSIDE_ERASE_SCOPE')
        require(vg.get('shared') is False and vg.get('foreign') is False, 'SHARED_OR_FOREIGN_VG')
    remaining, actions = set(maps), []
    while remaining:
        leaves = sorted(k for k in remaining if not (set(devices[k]['holders']) & remaining))
        require(bool(leaves), 'DM_DEPENDENCY_CYCLE')
        for k in leaves:
            row = maps[k]
            actions.append({'operation': 'deactivate-linear-lvm', 'kname': k,
                            'majmin': row['majmin'], 'dm_name': row['dm']['name'],
                            'dm_uuid': row['dm']['uuid'], 'parents': sorted(row['parents'])})
            remaining.remove(k)
    return {'schema_version': 'aidc-storage-teardown/v1', 'snapshot_sha256': digest(snapshot),
            'target_paths': sorted(target_paths), 'actions': actions,
            'metadata_deleted': False, 'force': False, 'qualified': False}
