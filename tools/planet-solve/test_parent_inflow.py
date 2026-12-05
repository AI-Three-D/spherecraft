import unittest
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import numpy as np
from parentInflow import PlanetInflow, entries, rim_indices, validate_world
from auditDrySinks import dirs
from auditSubcellScreen import cell_at


class ParentInflowTests(unittest.TestCase):
    def test_crossings_corners_boundary_and_tangencies(self):
        a = np.array([[-2,0],[-2,0],[0,0],[1,0],[1,0],[-2,1],[-2,1.1],[-2,-2],[0,1]], float)
        b = np.array([[0,0],[2,0],[2,0],[0,0],[2,0],[2,1],[2,1.1],[0,0],[0,-1]], float)
        valid, t = entries(a,b,1.,1.)
        np.testing.assert_array_equal(valid,[True,True,False,True,False,False,False,True,True])
        np.testing.assert_allclose(t[valid],[.5,.25,0.,.5,0.])

    def test_invalid_rectangles_are_rejected(self):
        with self.assertRaisesRegex(ValueError,'positive'):
            entries(np.zeros((1,2)),np.ones((1,2)),0,1)

    def test_different_worlds_and_missing_identity_are_not_silently_combined(self):
        a, b = 'a'*64, 'b'*64
        validate_world(a, a)
        with self.assertRaisesRegex(ValueError, 'different'):
            validate_world(a, b, allow_unverified=True)
        with self.assertRaisesRegex(ValueError, 'require'):
            validate_world(a, None)
        with self.assertRaisesRegex(ValueError, 'invalid'):
            validate_world('not-a-hash', a)
        validate_world(a, None, allow_unverified=True)

    def test_exit_positions_snap_to_the_window_edge(self):
        pos=np.array([[-2,0],[2,0],[0,-3],[0,3],[-2,-3]],float)
        y,x=rim_indices(pos,5,7,1.)
        np.testing.assert_array_equal(y,[0,4,2,2,0])
        np.testing.assert_array_equal(x,[3,3,0,6,0])

    def test_parent_terrain_changes_cannot_be_silently_omitted_from_child(self):
        with TemporaryDirectory() as directory:
            root=Path(directory);planet=root/'planet';flow=root/'flow';planet.mkdir();flow.mkdir()
            manifest=b'{"faceSize":2,"radiusM":100,"filesSHA256":{}}'
            (planet/'manifest.json').write_bytes(manifest)
            (flow/'summary.json').write_text(json.dumps({'inputManifestSHA256':hashlib.sha256(manifest).hexdigest(),
                                                         'filesSHA256':{'height.f64':'unused'}}))
            with self.assertRaisesRegex(ValueError,'terrain changes'):
                PlanetInflow(planet,flow)

    def test_subcell_uncertainty_follows_the_incoming_edge_without_claiming_certainty(self):
        parent=PlanetInflow.__new__(PlanetInflow)
        parent.n=8;parent.radius=1000.;parent.meta={'worldFingerprint':'a'*64};parent.allow_unverified_world=False
        parent.reject_detected_subcell_inflow=False
        count=6*parent.n**2;parent.receiver=np.full(count,-1,dtype=np.int32)
        source=4*parent.n+2;destination=4*parent.n+3;parent.receiver[source]=destination
        parent.discharge=np.zeros(count);parent.discharge[source]=42.
        parent.height=np.zeros(count);parent.kind=np.zeros(count,dtype=np.uint8);parent.stage=np.full(count,np.nan)
        parent.uncertainty=np.zeros(count,dtype=np.uint8);parent.uncertainty[source]=1
        grid=SimpleNamespace(base=np.zeros((6,6)),dx=100.,water=np.zeros((6,6),dtype=bool),level=np.full((6,6),np.nan))
        meta={'radius':1000.,'lat':0.,'lon':0.,'worldFingerprint':'a'*64}
        boundary=parent.boundaries(grid,meta)
        self.assertEqual(len(boundary.incoming),1)
        self.assertEqual(boundary.incoming[0]['sampledSubcellInfluence'],'detected')
        self.assertEqual(boundary.incoming[0]['parentTerminal'],'unassessed')
        self.assertAlmostEqual(boundary.inflow.sum(),42.)
        self.assertEqual(int(boundary.inflow_subcell_uncertain.sum()),1)
        parent.reject_detected_subcell_inflow=True
        with self.assertRaisesRegex(ValueError,'unresolved sampled subcell water'):
            parent.boundaries(grid,meta)
        parent.uncertainty[source]=0
        self.assertEqual(parent.boundaries(grid,meta).incoming[0]['sampledSubcellInfluence'],'not-detected')
        parent.reject_detected_subcell_inflow=False
        parent.uncertainty=None
        unassessed=parent.boundaries(grid,meta)
        self.assertEqual(unassessed.incoming[0]['sampledSubcellInfluence'],'unassessed')
        self.assertIsNone(unassessed.inflow_subcell_uncertain)
        parent.terminal_class=np.zeros(count,dtype=np.uint8)
        parent.reject_unresolved_terminal_inflow=True
        with self.assertRaisesRegex(ValueError,'dry or unbudgeted'):
            parent.boundaries(grid,meta)
        parent.terminal_class[source]=2
        self.assertEqual(parent.boundaries(grid,meta).incoming[0]['parentTerminal'],'ocean')

    def test_subcell_mask_must_match_and_remain_intact(self):
        with TemporaryDirectory() as directory:
            root=Path(directory);planet=root/'planet';flow=root/'flow';uncertain=root/'uncertain'
            for path in (planet,flow,uncertain):path.mkdir()
            def put(path,data):
                path.write_bytes(data);return hashlib.sha256(data).hexdigest()
            hashes={}
            for name in ('height.f32','kind.u8','stage.f32'):
                hashes[name]=put(planet/name,bytes(24 if name=='kind.u8' else 24*4))
            manifest=json.dumps({'faceSize':2,'radiusM':100,'worldFingerprint':'a'*64,'filesSHA256':hashes}).encode()
            manifest_hash=put(planet/'manifest.json',manifest)
            graph=np.full(24,-1,dtype='<i4').tobytes();discharge=np.zeros(24,dtype='<f8').tobytes()
            graph_hash=put(flow/'receiver.i32',graph);discharge_hash=put(flow/'discharge.f64',discharge)
            flow_summary=json.dumps({'inputManifestSHA256':manifest_hash,'filesSHA256':{'receiver.i32':graph_hash,'discharge.f64':discharge_hash}}).encode()
            summary_hash=put(flow/'summary.json',flow_summary)
            mask=bytes([1]+[0]*23);mask_hash=put(uncertain/'uncertain.u8',mask)
            (uncertain/'report.json').write_text(json.dumps({'inputManifestSHA256':manifest_hash,'flowSummarySHA256':summary_hash,
                'worldFingerprint':'a'*64,'filesSHA256':{'uncertain.u8':mask_hash}}))
            self.assertEqual(int(PlanetInflow(planet,flow,uncertainty_folder=uncertain).uncertainty.sum()),1)
            terminals=root/'terminals';terminals.mkdir();terminal_data=bytes(24)
            terminal_hash=put(terminals/'terminal-class.u8',terminal_data)
            terminal_report={'parentManifestSHA256':manifest_hash,'flowSummarySHA256':summary_hash,
                'worldFingerprint':'a'*64,'filesSHA256':{'terminal-class.u8':terminal_hash}}
            (terminals/'report.json').write_text(json.dumps(terminal_report))
            classified=PlanetInflow(planet,flow,terminal_folder=terminals,reject_unresolved_terminal_inflow=True)
            self.assertEqual(int(classified.terminal_class.sum()),0)
            terminal_report['filesSHA256']['terminal-class.u8']=put(terminals/'terminal-class.u8',bytes([2]+[0]*23))
            (terminals/'report.json').write_text(json.dumps(terminal_report))
            with self.assertRaisesRegex(ValueError,'disagrees'):
                PlanetInflow(planet,flow,terminal_folder=terminals)
            with self.assertRaisesRegex(ValueError,'requires an uncertainty survey'):
                PlanetInflow(planet,flow,reject_detected_subcell_inflow=True)
            with self.assertRaisesRegex(ValueError,'requires a terminal classification'):
                PlanetInflow(planet,flow,reject_unresolved_terminal_inflow=True)
            (uncertain/'uncertain.u8').write_bytes(bytes(24))
            with self.assertRaisesRegex(ValueError,'does not match'):
                PlanetInflow(planet,flow,uncertainty_folder=uncertain)

    def test_subcell_window_screen_keeps_boundary_candidates_and_excludes_far_cells(self):
        parent=PlanetInflow.__new__(PlanetInflow);parent.n=8;parent.radius=1000.
        parent.meta={'worldFingerprint':'a'*64};parent.allow_unverified_world=False
        nearby=4*8+2;opposite=8*8+4*8+2
        parent.subcell_source_cells=np.array([nearby,opposite],dtype=np.int64)
        # A point near the source cell corner, rather than its centre.
        direction=np.array([1.,.003,.252]);direction/=np.linalg.norm(direction)
        meta={'radius':1000.,'lat':float(np.rad2deg(np.arcsin(direction[1]))),
              'lon':float(np.rad2deg(np.arctan2(direction[2],direction[0]))),'worldFingerprint':'a'*64}
        grid=SimpleNamespace(base=np.zeros((5,5)),dx=10.)
        result=parent.possible_subcell_water(grid,meta)
        self.assertIn(nearby,result);self.assertNotIn(opposite,result)
        parent.subcell_source_cells=None
        with self.assertRaisesRegex(ValueError,'unavailable'):
            parent.possible_subcell_water(grid,meta)

    def test_subcell_audit_cell_inverse_matches_all_cube_face_centres(self):
        n=8;indices=np.arange(6*n*n)
        np.testing.assert_array_equal([cell_at(d,n) for d in dirs(indices,n)],indices)

    def test_subcell_identity_requires_matching_registry_and_does_not_verify_outlet(self):
        parent=PlanetInflow.__new__(PlanetInflow)
        parent.lake_owner_namespace='a'*64
        parent.subcell_lakes={7:{'index':7,'key':'lake-seven','levelM':12.,'cells':(1,2)}}
        parent.possible_subcell_water=lambda grid,meta:np.array([2])
        grid=SimpleNamespace(lake_owner=None,lake_owner_namespace=None,
                             lake=np.array([[True,False]]),level=np.array([[12.,np.nan]]))
        def result():return parent.describe_subcell_water(grid,{})[0]
        self.assertEqual(result()['status'],'owner-unavailable')
        grid.lake_owner=np.array([[7,0]],dtype=np.uint32)
        grid.lake_owner_namespace='b'*64
        self.assertEqual(result()['status'],'owner-unavailable')
        grid.lake_owner_namespace='a'*64
        self.assertEqual(result()['status'],'represented-at-samples')
        self.assertEqual(result()['sampleCount'],1)
        self.assertEqual(result()['outletStatus'],'unverified')
        grid.level[0,0]=12.1
        self.assertEqual(result()['status'],'stage-mismatch')
        grid.lake_owner[0,0]=0
        self.assertEqual(result()['status'],'not-sampled')


if __name__ == '__main__': unittest.main()
