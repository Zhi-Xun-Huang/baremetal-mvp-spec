"""Entirely synthetic capabilities/responses; no hardware import or execution."""
import unittest

from aidc_storage.core import Blocked
from aidc_storage.namespace_scope import namespace_ids, prove_scope, query_mode


class NamespaceScopeTests(unittest.TestCase):
    def test_static_single_capability_uses_active_proof_not_nn_alone(self):
        mode=query_mode(2,1,1)
        self.assertEqual('static-single-active-list',mode)
        proof=prove_scope(2,1,1,mode,{'nsid_list':[{'nsid':1}]})
        self.assertEqual([1],proof['active_namespace_ids'])
        self.assertNotIn('allocated_namespace_ids',proof)
        self.assertEqual(1,proof['namespace_id_upper_bound'])
        for rows in ([],[{'nsid':2}],[{'nsid':1},{'nsid':2}]):
            with self.assertRaises(Blocked):prove_scope(2,1,1,mode,{'nsid_list':rows})

    def test_management_or_multi_limit_requires_allocated_list(self):
        for oacs,nn in ((10,1),(10,256),(2,256),(2,None)):
            self.assertEqual('allocated-list',query_mode(oacs,nn,1))
            proof=prove_scope(oacs,nn,1,'allocated-list',{'nsid_list':[{'nsid':1}]})
            self.assertEqual([1],proof['allocated_namespace_ids'])
            self.assertNotIn('active_namespace_ids',proof)
        with self.assertRaises(Blocked):prove_scope(10,256,1,'allocated-list',{'nsid_list':[{'nsid':1},{'nsid':7}]})
        with self.assertRaises(Blocked):prove_scope(10,1,1,'static-single-active-list',{'nsid_list':[{'nsid':1}]})

    def test_unknown_schema_duplicate_bool_and_unordered_lists_block(self):
        for value in (None,{}, {'nsid_list':[1]}, {'nsid_list':[{'nsid':True}]},
                      {'nsid_list':[{'nsid':0}]}, {'nsid_list':[{'nsid':1,'other':'SYN'}]},
                      {'nsid_list':[{'nsid':1},{'nsid':1}]},
                      {'nsid_list':[{'nsid':2},{'nsid':1}]}, {'nsid_list':[],'extra':'SYN'}):
            with self.assertRaises(Blocked):namespace_ids(value)

    def test_invalid_or_unknown_capability_never_chooses_static_branch(self):
        for oacs,nn,nsid in ((True,1,1),(0,1,1),(2,True,1),(2,0,1),(2,-1,1),
                             (2,1,True),(2,1,2),(2,1,0),(2,1,0xffffffff)):
            with self.assertRaises(Blocked):query_mode(oacs,nn,nsid)

    def test_missing_namespace_list_cannot_be_replaced_by_capacity(self):
        for mode,oacs,nn in (('allocated-list',10,256),('static-single-active-list',2,1)):
            with self.assertRaises(Blocked):prove_scope(oacs,nn,1,mode,None)

    def test_allocated_mode_rejects_nsid_outside_known_limit(self):
        for oacs,nn,nsid in ((10,1,2),(2,2,3),(10,256,257)):
            with self.assertRaisesRegex(Blocked,'NVME_NSID_OUTSIDE_LIMIT'):query_mode(oacs,nn,nsid)

    def test_mode_inversion_and_list_bounds_fail_closed(self):
        with self.assertRaises(Blocked):prove_scope(2,1,1,'allocated-list',{'nsid_list':[{'nsid':1}]})
        self.assertEqual(1024,len(namespace_ids({'nsid_list':[{'nsid':i} for i in range(1,1025)]})))
        with self.assertRaises(Blocked):namespace_ids({'nsid_list':[{'nsid':i} for i in range(1,1026)]})
        with self.assertRaises(Blocked):namespace_ids({'nsid_list':[{'nsid':0xffffffff}]})
        proof=prove_scope(10,256,1,'allocated-list',{'nsid_list':[{'nsid':1}]})
        self.assertTrue(proof['requires_native_guards'])
        self.assertEqual('namespace-list-only',proof['scope_proof_level'])


if __name__=='__main__':unittest.main()
