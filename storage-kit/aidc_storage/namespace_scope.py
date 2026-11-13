"""Pure capability-based namespace proof; no model names, commands or fallback."""
from .core import require


def query_mode(oacs, nn, nsid):
    require(type(oacs) is int and 0 <= oacs <= 0xffff and oacs & 2,
            'NVME_FORMAT_CAPABILITY_INVALID')
    require(type(nsid) is int and 1 <= nsid <= 0xfffffffe, 'NVME_NSID_INVALID')
    require(nn is None or (type(nn) is int and 1 <= nn <= 0xfffffffe), 'NVME_NAMESPACE_LIMIT_INVALID')
    require(nn is None or nsid <= nn, 'NVME_NSID_OUTSIDE_LIMIT')
    # OACS bit 3 advertises Namespace Management/Attachment. NN is an
    # upper bound on valid NSIDs, NOT a count of allocated namespaces.
    # NN=1 only establishes a complete bound when combined with observing
    # active NSID 1, no Namespace Management, and parent native geometry /
    # single-PCIe-controller / non-shared namespace checks.
    if not (oacs & 8) and nn == 1:
        require(nsid == 1, 'NVME_NSID_OUTSIDE_STATIC_LIMIT')
        return 'static-single-active-list'
    return 'allocated-list'


def namespace_ids(value):
    require(isinstance(value, dict) and set(value) == {'nsid_list'}, 'NVME_NAMESPACE_RESPONSE_INVALID')
    rows = value['nsid_list']
    require(isinstance(rows, list) and len(rows) <= 1024, 'NVME_NAMESPACE_RESPONSE_INVALID')
    require(all(isinstance(row, dict) and set(row) == {'nsid'}
                and type(row['nsid']) is int and 1 <= row['nsid'] <= 0xfffffffe for row in rows),
            'NVME_NAMESPACE_RESPONSE_INVALID')
    ids = [row['nsid'] for row in rows]
    require(ids == sorted(set(ids)), 'NVME_NAMESPACE_RESPONSE_INVALID')
    return ids


def prove_scope(oacs, nn, nsid, mode, response):
    require(mode == query_mode(oacs, nn, nsid), 'NVME_NAMESPACE_QUERY_MODE_CHANGED')
    ids = namespace_ids(response)
    require(ids == [nsid], 'NVME_SINGLE_NAMESPACE_NOT_PROVEN')
    result = {'namespace_scope_source': mode, 'proven_namespace_ids': ids,
              'namespace_management_supported': bool(oacs & 8),
              'scope_proof_level': 'namespace-list-only', 'requires_native_guards': True}
    if nn is not None:
        result['namespace_id_upper_bound'] = nn
    if mode == 'allocated-list':
        result['allocated_namespace_ids'] = ids
    else:
        # Never label active-list output as an observed allocated-list response.
        result.update(active_namespace_ids=ids, namespace_id_upper_bound=nn)
    return result
