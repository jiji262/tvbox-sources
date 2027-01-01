import os
import tempfile
import threading
import unittest
from unittest.mock import patch
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from starlette.testclient import TestClient
from family_service.app import create_app
from family_service.database import production_store
from family_service.store import FamilyStore


class FamilyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = str(Path(tmp.name) / "house.db")
        self.start()

    def start(self):
        store = FamilyStore(self.path)
        self.client = TestClient(create_app(lambda: store))

    def post(self, action, data=None, token=""):
        return self.client.post("/v1/family/" + action, json=data or {},
                                headers={"Authorization": "Bearer " + token} if token else {})

    def test_two_devices_resume_across_redeployment_and_last_leave(self):
        first = self.post("create").json()
        second = self.post("join", {"code": first["code"]}).json()
        self.assertEqual(self.post("confirm", token=second["token"]).status_code, 200)
        self.assertEqual(second["code"], first["code"])
        self.assertTrue(second["permanent"])
        item = movie(55)
        self.post("sync", {"history": [item]}, first["token"]).raise_for_status()
        self.start()
        self.assertEqual(self.post("sync", token=second["token"]).json()["history"], [item])
        self.post("sync", {"deleted": {"line:1": 60}}, second["token"]).raise_for_status()
        reply = self.post("sync", {"history": [item]}, first["token"]).json()
        self.assertEqual((reply["history"], reply["deleted"]), ([], {"line:1": 60}))
        code = self.post("invite", token=first["token"]).json()["code"]
        for device in (first, second):
            self.post("leave", token=device["token"]).raise_for_status()
        self.assertEqual(self.post("join", {"code": code}).status_code, 403)

    def test_staged_clear_is_invisible_until_matching_final_part(self):
        token = self.post("create").json()["token"]
        self.post("sync", {"history": [movie(100)]}, token).raise_for_status()
        transfer = "ab" * 16
        self.post("sync-stage", {"transferId": transfer,"clearedAt": 200}, token).raise_for_status()
        self.assertEqual(self.post("sync", token=token).json()["history"], [movie(100)])
        self.assertEqual(self.post("sync-finish", {"transferId": "cd"*16}, token).status_code, 409)
        self.assertEqual(self.post("sync-finish", {"transferId": transfer}, token).json()["history"], [])

    def test_large_first_sync_has_no_partial_state_and_returns_all_items(self):
        first = self.post("create").json()
        second = self.post("join", {"code": first["code"]}).json()
        movies = [dict(movie(i+5), movieId=i, remarks="x"*28000) for i in range(100)]
        dramas = [dict(drama=dict(id=dict(source="Hongguo", value=str(i)), title="短剧",
                                  description="y"*28000), episodeId="1", episodeTitle="第一集",
                       positionMs=5, updatedAtMs=90+i) for i in range(100)]
        transfer = "57"*16
        self.post("sync-stage", {"transferId": transfer, "history": movies}, first["token"]).raise_for_status()
        self.assertEqual(self.post("sync", token=second["token"]).json()["history"], [])
        reply = self.post("sync-finish", {"transferId": transfer, "dramas": dramas}, first["token"])
        reply.raise_for_status()
        self.assertGreater(len(reply.content), 4_500_000)
        for kind in ("history", "dramas"):
            self.assertEqual(len(reply.json()[kind]), 100)
        self.assertIn("no-store", reply.headers["cache-control"])
        self.assertEqual(self.post("sync", token=second["token"]).json()["history"], reply.json()["history"])

    def test_expired_upload_is_erased_on_regular_sync(self):
        token = self.post("create").json()["token"]
        transfer = "ab" * 16
        self.post("sync-stage", {"transferId": transfer, "history": [movie(12)]}, token).raise_for_status()
        with patch("family_service.uploads.time.time", return_value=4_000_000_000):
            self.post("sync", token=token).raise_for_status()
        # 恢复时钟后仍不能提交，过期的记录已经从存储移除。
        self.assertEqual(self.post("sync-finish", {"transferId": transfer}, token).status_code, 409)

    def test_expired_unconfirmed_families_are_pruned_together(self):
        store = FamilyStore(self.path)
        with store.database.transaction() as db:
            for i in range(64):
                device = f"abandoned-{i}"
                db.execute("INSERT INTO devices VALUES(?,?)", (device, device))
                db.execute("INSERT INTO unconfirmed VALUES(?,0)", (device,))
        self.post("create").raise_for_status()
        with store.database.transaction() as db:
            for table, field in (("devices", "token"), ("unconfirmed", "device")):
                self.assertIsNone(db.execute(f"SELECT 1 FROM {table} WHERE {field} LIKE 'abandoned-%'").fetchone())

    def test_old_client_single_request_within_platform_limit(self):
        token = self.post("create").json()["token"]
        movies = [dict(movie(i+5), movieId=i, remarks="x"*28_000) for i in range(80)]
        dramas = [dict(drama=dict(id=dict(source="Hongguo", value=str(i)), title="短剧",
                                  description="y"*24_000), episodeId="1", episodeTitle="第一集",
                       positionMs=5, updatedAtMs=90+i) for i in range(80)]
        result = self.post("sync", {"history": movies, "dramas": dramas}, token)
        self.assertGreater(len(result.request.content), 4_000_000)
        result.raise_for_status()

    def test_clock_corrections_survive_retries_near_long_max(self):
        token = self.post("create").json()["token"]
        future = 2**63-2
        batch = {"clearedAt": future, "history": [movie(future+1)]}
        first = self.post("sync", batch, token).json()
        second = self.post("sync", batch, token).json()
        self.assertGreater(first["history"][0]["updatedAtEpochMs"], first["clearedAt"])
        self.assertEqual(second["history"], first["history"])

    def test_concurrent_cold_start_constructs_only_one_store(self):
        entered, competing, release = threading.Event(), threading.Event(), threading.Event()

        def construct(*_):
            entered.set()
            release.wait(timeout=2)
            return object()

        def second_request():
            competing.set()
            return production_store()

        settings = {"TURSO_DATABASE_URL": "libsql://unused.invalid", "TURSO_AUTH_TOKEN": "test"}
        with (patch.dict(os.environ, settings), patch("family_service.database._store", None),
              patch("family_service.store.FamilyStore", side_effect=construct)):
            with ThreadPoolExecutor(2) as pool:
                first = pool.submit(production_store)
                self.assertTrue(entered.wait(timeout=2))
                second = pool.submit(second_request)
                self.assertTrue(competing.wait(timeout=2))
                release.set()
                self.assertIs(first.result(), second.result())

    def test_fixed_code_survives_restart_and_concurrent_joins_years_later(self):
        owner = self.post("create").json()
        self.assertTrue(owner["permanent"])
        self.start()
        with patch("family_service.store.time.time", return_value=4_000_000_000), ThreadPoolExecutor(2) as pool:
            jobs = [pool.submit(self.post, "join", {"code": owner["code"]}) for _ in range(2)]
            members = [j.result().json() for j in jobs]
            self.assertNotEqual(members[0]["token"], members[1]["token"])
            for member in members:
                self.assertEqual(member["code"], owner["code"])
                reply = self.post("invite", token=member["token"]).json()
                self.assertTrue(reply["permanent"])
                self.assertEqual(reply["code"], owner["code"])
            self.post("leave", token=owner["token"]).raise_for_status()
            self.post("join", {"code": owner["code"]}).raise_for_status()

    def test_collision_and_retired_code_cannot_reassign_a_family(self):
        with patch("family_service.store.secrets.randbelow", side_effect=[1, 1, 2, 1, 3]):
            first = self.post("create").json()
            self.assertEqual(first["code"], "00000001")
            self.assertEqual(self.post("create").json()["code"], "00000002")
            self.post("leave", token=first["token"]).raise_for_status()
            self.assertEqual(self.post("create").json()["code"], "00000003")
        self.assertEqual(self.post("join", {"code": first["code"]}).status_code, 403)

    def test_existing_family_gets_one_code_and_keeps_history(self):
        owner = self.post("create").json()
        self.post("sync", {"history": [movie(55)]}, owner["token"]).raise_for_status()
        store = FamilyStore(self.path)
        with store.database.transaction() as db:
            db.execute("DROP TABLE family_codes")
        self.start()
        code = self.post("invite", token=owner["token"]).json()["code"]
        self.assertEqual(self.post("invite", token=owner["token"]).json()["code"], code)
        member = self.post("join", {"code": code}).json()
        self.assertEqual(self.post("sync", token=member["token"]).json()["history"], [movie(55)])

    def test_stage_is_device_bound_and_failure_rolls_back(self):
        owner = self.post("create").json()
        other = self.post("join", {"code": owner["code"]}).json()["token"]
        transfer = "81"*16
        self.post("sync-stage", {"transferId": transfer, "history": [movie(12)]}, owner["token"]).raise_for_status()
        self.assertEqual(self.post("sync-finish", {"transferId": transfer}, other).status_code, 409)
        self.assertEqual(self.post("sync-finish", {"transferId": transfer, "dramas": [42]}, owner["token"]).status_code, 400)
        self.assertEqual(self.post("sync", token=other).json()["history"], [])
        self.assertEqual(self.post("sync-finish", {"transferId": transfer}, owner["token"]).json()["history"], [movie(12)])


def movie(stamp):
    return dict(movieId=1, apiLineId="line", apiLineName="测试", movieName="测试片", posterUrl="",
                typeName="", remarks="", sourceName="", episodeTitle="第一集", episodeUrl="https://example.test/1",
                sourceIndex=0, episodeIndex=0, positionMs=10, durationMs=60, updatedAtEpochMs=stamp)
