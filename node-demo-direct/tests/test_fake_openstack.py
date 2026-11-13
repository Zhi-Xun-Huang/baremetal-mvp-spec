"""W-16 S0: tests for the FakeOpenStack batch switches. Synthetic data only.

Every switch is opt-in. The first class proves that a double built without switches behaves like before.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'server'))

from fake_openstack import FakeOpenStack  # noqa: E402
from openstack_api import ApiFailure  # noqa: E402

A, B, C = 'node-A', 'node-B', 'node-C'
NET = 'net-1'


def node(uuid, state='available'):
    return {'uuid': uuid, 'name': 'name-' + uuid, 'provision_state': state, 'power_state': 'power off',
            'target_provision_state': None, 'maintenance': False, 'last_error': None, 'instance_info': {}}


def build(**kw):
    return FakeOpenStack(nodes=[node(A), node(B), node(C)], **kw)


def net_port(ip, network=NET, subnet='sub-1'):
    return {'network_id': network, 'name': 'port-' + ip, 'fixed_ips': [{'subnet_id': subnet, 'ip_address': ip}]}


class DefaultBehaviourUnchanged(unittest.TestCase):
    def test_provision_is_instant_and_global_inject_is_fifo(self):
        api = build()
        api.set_node_provision_state(A, 'active')
        self.assertEqual(api.get_node(A)['provision_state'], 'active')
        api.inject('set_node_provision_state', outcome='rejected')
        with self.assertRaises(ApiFailure) as raised:
            api.set_node_provision_state(B, 'active')
        self.assertEqual(raised.exception.outcome, 'rejected')
        api.set_node_provision_state(C, 'active')
        self.assertEqual(api.get_node(B)['provision_state'], 'available')
        self.assertEqual(api.get_node(C)['provision_state'], 'active')

    def test_duplicate_ip_and_vif_are_accepted_without_strict(self):
        api = build()
        api.create_network_port(**net_port('10.0.0.5'))
        api.create_network_port(**net_port('10.0.0.5'))
        api.attach_vif_to_node(A, 'vif-1')
        api.attach_vif_to_node(B, 'vif-1')
        self.assertEqual(len(api.network_port_data), 2)
        self.assertEqual(api.vifs, {A: ['vif-1'], B: ['vif-1']})

    def test_max_active_deploys_is_ignored_unless_staged(self):
        api = build(max_active_deploys=1)
        for n in (A, B, C):
            api.set_node_provision_state(n, 'active')
        self.assertTrue(all(api.get_node(n)['provision_state'] == 'active' for n in (A, B, C)))


class NodeScopedFaults(unittest.TestCase):
    def test_fault_hits_only_the_named_node(self):
        api = build()
        api.inject('set_node_provision_state', node=B, timeout=True)
        api.set_node_provision_state(A, 'active')
        with self.assertRaises(ApiFailure) as raised:
            api.set_node_provision_state(B, 'active')
        self.assertEqual(raised.exception.outcome, 'unknown')
        api.set_node_provision_state(C, 'active')
        self.assertEqual([api.get_node(n)['provision_state'] for n in (A, C)], ['active', 'active'])
        # The fault was consumed: the same node works again.
        api.set_node_provision_state(B, 'active')

    def test_node_can_be_named_by_name_and_order_of_calls_is_irrelevant(self):
        api = build()
        api.inject('set_node_provision_state', node='name-' + C, outcome='rejected')
        for n in (C, B, A):
            if n == C:
                with self.assertRaises(ApiFailure):
                    api.set_node_provision_state(n, 'active')
            else:
                api.set_node_provision_state(n, 'active')

    def test_applied_unknown_fault_changes_state_then_raises(self):
        api = build()
        api.inject('set_node_provision_state', node=A, after=True)
        with self.assertRaises(ApiFailure) as raised:
            api.set_node_provision_state(A, 'active')
        self.assertEqual(raised.exception.outcome, 'unknown')
        self.assertEqual(api.get_node(A)['provision_state'], 'active')

    def test_node_fault_does_not_consume_global_fault_and_vice_versa(self):
        api = build()
        api.inject('set_node_provision_state', outcome='rejected')
        api.inject('set_node_provision_state', node=B, outcome='rejected')
        with self.assertRaises(ApiFailure):
            api.set_node_provision_state(B, 'active')
        self.assertEqual(len(api.faults['set_node_provision_state']), 1)
        with self.assertRaises(ApiFailure):
            api.set_node_provision_state(A, 'active')
        self.assertEqual(api.faults['set_node_provision_state'], [])


class CallsCarryNode(unittest.TestCase):
    def test_node_is_recorded_for_node_scoped_calls_only(self):
        api = build()
        api.get_node(A)
        api.get_node('name-' + B)
        api.patch_node(C, [{'op': 'add', 'path': '/instance_info/x', 'value': 1}])
        api.attach_vif_to_node(A, 'vif-a')
        api.create_network_port(**net_port('10.0.0.9'))
        api.nodes()
        by_op = [(c['op'], c['node']) for c in api.calls]
        self.assertEqual(by_op, [('get_node', A), ('get_node', B), ('patch_node', C),
                                 ('attach_vif_to_node', A), ('create_network_port', None), ('nodes', None)])

    def test_write_counts_per_node(self):
        api = build()
        api.set_node_provision_state(A, 'active')
        api.set_node_provision_state(A, 'deleted')
        api.set_node_provision_state(B, 'active')
        writes = {}
        for c in api.calls:
            if c['write']:
                writes[c['node']] = writes.get(c['node'], 0) + 1
        self.assertEqual(writes, {A: 2, B: 1})


class StrictConflicts(unittest.TestCase):
    def test_duplicate_fixed_ip_on_same_network_is_rejected_and_not_stored(self):
        api = build(strict=True)
        api.create_network_port(**net_port('10.0.0.5'))
        with self.assertRaises(ApiFailure) as raised:
            api.create_network_port(**net_port('10.0.0.5'))
        self.assertEqual(raised.exception.outcome, 'rejected')
        self.assertEqual(len(api.network_port_data), 1)

    def test_same_ip_on_another_network_and_other_ips_are_fine(self):
        api = build(strict=True)
        api.create_network_port(**net_port('10.0.0.5'))
        api.create_network_port(**net_port('10.0.0.5', network='net-2'))
        api.create_network_port(**net_port('10.0.0.6'))
        self.assertEqual(len(api.network_port_data), 3)

    def test_preexisting_port_conflicts(self):
        existing = {'id': 'p-1', 'network_id': NET, 'fixed_ips': [{'subnet_id': 'sub-1', 'ip_address': '10.0.0.7'}]}
        api = build(strict=True, network_ports=[existing])
        with self.assertRaises(ApiFailure):
            api.create_network_port(**net_port('10.0.0.7'))

    def test_vif_already_bound_to_another_node_is_rejected(self):
        api = build(strict=True)
        api.attach_vif_to_node(A, 'vif-1')
        with self.assertRaises(ApiFailure) as raised:
            api.attach_vif_to_node(B, 'vif-1')
        self.assertEqual(raised.exception.outcome, 'rejected')
        self.assertEqual(api.vifs, {A: ['vif-1']})
        api.attach_vif_to_node(B, 'vif-2')
        self.assertEqual(api.vifs[B], ['vif-2'])

    def test_detach_frees_the_vif_for_another_node(self):
        api = build(strict=True)
        api.attach_vif_to_node(A, 'vif-1')
        api.detach_vif_from_node(A, 'vif-1')
        api.attach_vif_to_node(B, 'vif-1')
        self.assertEqual(api.vifs[B], ['vif-1'])


class StagedStateMachine(unittest.TestCase):
    def test_deploy_walks_through_intermediate_states_only_on_advance(self):
        api = build(staged=True)
        api.set_node_provision_state(A, 'active')
        self.assertEqual(api.get_node(A)['provision_state'], 'deploying')
        self.assertEqual(api.get_node(A)['target_provision_state'], 'active')
        self.assertEqual(api.get_node(A)['provision_state'], 'deploying')  # reads never advance
        self.assertEqual(api.advance(A), 'wait call-back')
        self.assertEqual(api.advance(A), 'active')
        self.assertIsNone(api.get_node(A)['target_provision_state'])
        self.assertEqual(api.advance(A), 'active')  # nothing pending: no-op

    def test_clean_goes_cleaning_then_manageable(self):
        api = build(staged=True)
        api.set_node_provision_state(A, 'clean')
        self.assertEqual(api.get_node(A)['provision_state'], 'cleaning')
        self.assertEqual(api.advance(A, steps=5), 'manageable')
        self.assertEqual(api.pending, {})

    def test_other_targets_stay_instant(self):
        api = build(staged=True)
        api.set_node_provision_state(A, 'manage')
        self.assertEqual(api.get_node(A)['provision_state'], 'manageable')
        api.set_node_provision_state(B, 'deleted')
        self.assertEqual(api.get_node(B)['provision_state'], 'available')

    def test_nodes_advance_independently(self):
        api = build(staged=True)
        api.set_node_provision_state(A, 'active')
        api.set_node_provision_state(B, 'active')
        api.advance(A, steps=2)
        self.assertEqual(api.get_node(A)['provision_state'], 'active')
        self.assertEqual(api.get_node(B)['provision_state'], 'deploying')
        self.assertEqual(api.advance_all(), {B: 'wait call-back'})

    def test_staged_node_fault_is_scoped_and_leaves_state_untouched(self):
        api = build(staged=True)
        api.inject('set_node_provision_state', node=A, outcome='rejected')
        with self.assertRaises(ApiFailure):
            api.set_node_provision_state(A, 'active')
        self.assertEqual(api.get_node(A)['provision_state'], 'available')
        self.assertNotIn(A, api.pending)


class SharedCapacity(unittest.TestCase):
    def test_deploy_beyond_capacity_is_unknown_and_not_applied(self):
        api = build(staged=True, max_active_deploys=2)
        api.set_node_provision_state(A, 'active')
        api.set_node_provision_state(B, 'active')
        with self.assertRaises(ApiFailure) as raised:
            api.set_node_provision_state(C, 'active')
        self.assertEqual(raised.exception.outcome, 'unknown')
        self.assertEqual(raised.exception.kind, 'http_503')
        self.assertEqual(api.get_node(C)['provision_state'], 'available')
        self.assertNotIn(C, api.pending)

    def test_finishing_a_deploy_frees_a_slot(self):
        api = build(staged=True, max_active_deploys=1)
        api.set_node_provision_state(A, 'active')
        with self.assertRaises(ApiFailure):
            api.set_node_provision_state(B, 'active')
        api.advance(A, steps=2)
        api.set_node_provision_state(B, 'active')
        self.assertEqual(api.get_node(B)['provision_state'], 'deploying')

    def test_capacity_does_not_limit_cleaning(self):
        api = build(staged=True, max_active_deploys=1)
        api.set_node_provision_state(A, 'active')
        api.set_node_provision_state(B, 'clean')
        self.assertEqual(api.get_node(B)['provision_state'], 'cleaning')

    def test_rejected_attempt_is_still_recorded_as_a_write_call_for_that_node(self):
        api = build(staged=True, max_active_deploys=1)
        api.set_node_provision_state(A, 'active')
        with self.assertRaises(ApiFailure):
            api.set_node_provision_state(B, 'active')
        self.assertEqual([c['node'] for c in api.calls if c['op'] == 'set_node_provision_state'], [A, B])


if __name__ == '__main__':
    unittest.main()
