import datetime
import importlib.util
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("harvest_observe", Path(__file__).parents[1] / "scripts" / "harvest-observe.py")
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)

class HarvestEvidenceTest(unittest.TestCase):
    def test_activity_and_last_receipt_are_optional_dates_only(self):
        zone = datetime.timezone(datetime.timedelta(hours=8))
        now = datetime.datetime(2026, 11, 1, 12, tzinfo=zone)
        cases = [
            (False, None, '{}', None, None),
            (True, 'not a timestamp', '{invalid', None, None),
            (True, None, '[]', None, None),
            (True, '', 'null', None, None),
            (True, None, '', None, None),
            (True, '2026-10-29 19:42:00', '{"2026-10-29":{"message":"PRIVATE_MESSAGE"},"2026-11-02":{},"2026-02-30":{},"20261030":{}}', '2026-10-29T19:42:00+08:00', '2026-10-29'),
            (True, '2026-10-29T11:42:00+00:00', '{"2026-11-01":{},"2026-10-31":{}}', '2026-10-29T11:42:00+00:00', '2026-11-01'),
        ]
        for present, activity, raw, expected_activity, expected_day in cases:
            with self.subTest(present=present, activity=activity, raw=raw), tempfile.TemporaryDirectory() as folder:
                database = Path(folder) / 'harvest.sqlite'
                conn = sqlite3.connect(database)
                conn.execute('CREATE TABLE mysite_mysite(mirror TEXT,nickname TEXT,user_id TEXT,username TEXT,sign_info TEXT,available INTEGER,sign_in INTEGER' + (',latest_active TEXT' if present else '') + ')')
                values = ['https://fixture.example', 'fixture', '7', 'fixture', raw, 1, 1] + ([activity] if present else [])
                conn.execute('INSERT INTO mysite_mysite VALUES(' + ','.join('?' for _ in values) + ')', values)
                conn.commit(); conn.close()
                before = database.read_bytes()
                with patch.object(observer, 'ZoneInfo', return_value=zone):
                    result = observer.export(str(database), now=now)
                self.assertEqual(before, database.read_bytes())
                self.assertTrue(result['checkinInventoryComplete'])
                self.assertEqual(result['sites'][0]['latestActive'], expected_activity)
                self.assertEqual(result['sites'][0]['lastReceiptDay'], expected_day)
                self.assertNotIn('PRIVATE_MESSAGE', observer.json.dumps(result))
                self.assertNotIn('message', result['sites'][0])

    def test_success_requires_explicit_positive_evidence(self):
        self.assertEqual(observer.classify('签到成功 这是第 1 次'), 'signed')
        self.assertEqual(observer.classify('已签到，请勿重复操作'), 'already_signed')
        self.assertEqual(observer.classify('您今天已经在其他地方签到了哦！'), 'already_signed')
        self.assertEqual(observer.classify('成功,已连续签到81天,魔力值加170'), 'signed')
        self.assertEqual(observer.classify('今日签到排名：1 / 1 这是您的第209次签到，已连续签到209天，本次签到获得1000个'), 'signed')
        self.assertEqual(observer.classify('未签到'), 'not_signed')
        self.assertEqual(observer.classify('签到失败'), 'failed')
        for text in ['HTTP 200', '抓取成功', '请求超时', '']:
            self.assertEqual(observer.classify(text), 'unknown')

    def test_only_current_day_explicit_failure_is_an_observed_failure(self):
        shanghai = datetime.timezone(datetime.timedelta(hours=8))
        now = datetime.datetime(2026, 9, 20, 9, 0, tzinfo=shanghai)
        with tempfile.TemporaryDirectory() as folder:
            database = Path(folder) / 'harvest.sqlite'
            conn = sqlite3.connect(database)
            conn.execute('CREATE TABLE mysite_mysite(mirror TEXT, nickname TEXT, user_id TEXT, username TEXT, sign_info TEXT)')
            conn.execute('CREATE TABLE harvest_schedule_task(task TEXT, enabled INTEGER)')
            conn.execute('CREATE TABLE harvest_schedule_result(id INTEGER, task_name TEXT, status TEXT, date_created TEXT, date_done TEXT)')
            conn.execute('INSERT INTO harvest_schedule_task VALUES(?,?)', ('自动签到任务', 1))
            conn.execute('INSERT INTO harvest_schedule_result VALUES(?,?,?,?,?)', (5, '自动签到任务', 'SUCCESS', '2026-09-20T08:00:00+08:00', '2026-09-20T08:01:00+08:00'))
            for origin, status, day in [('https://failed.example', '签到失败', '2026-09-20'),
                                        ('https://old.example', '未签到', '2026-09-19'),
                                        ('https://absent.example', '请求超时', '2026-09-20')]:
                record = {day: {'message': status, 'created_at': f'{day}T08:00:00+08:00'}}
                conn.execute('INSERT INTO mysite_mysite VALUES(?,?,?,?,?)', (origin, 'fixture', '7', 'fixture', observer.json.dumps(record)))
            conn.commit()
            conn.close()
            with patch.object(observer, 'ZoneInfo', return_value=shanghai):
                result = observer.export(str(database), now=now)
        statuses = {item['origin']: item for item in result['sites']}
        self.assertEqual(statuses['https://failed.example']['status'], 'failed')
        self.assertFalse(statuses['https://failed.example']['evidence']['authoritative'])
        self.assertEqual(statuses['https://old.example']['status'], 'unknown')
        self.assertEqual(statuses['https://absent.example']['status'], 'unknown')
        self.assertEqual(result['taskCompletion']['status'], 'completed')
        self.assertEqual(result['taskCompletion']['resultId'], 5)
        self.assertFalse(result['checkinInventoryComplete'])

    def test_live_site_switches_are_exported_without_account_credentials(self):
        shanghai = datetime.timezone(datetime.timedelta(hours=8))
        now = datetime.datetime(2026, 10, 2, 9, 0, tzinfo=shanghai)
        with tempfile.TemporaryDirectory() as folder:
            database = Path(folder) / 'harvest.sqlite'
            conn = sqlite3.connect(database)
            conn.execute('CREATE TABLE mysite_mysite(mirror TEXT,nickname TEXT,user_id TEXT,username TEXT,sign_info TEXT,available INTEGER,sign_in INTEGER)')
            for origin, available, enabled in [('https://managed.example', 1, 1), ('https://disabled.example', 1, 0), ('https://unavailable.example', 0, 1)]:
                conn.execute('INSERT INTO mysite_mysite VALUES(?,?,?,?,?,?,?)', (origin, 'fixture', '7', 'fixture', '{}', available, enabled))
            conn.commit(); conn.close()
            with patch.object(observer, 'ZoneInfo', return_value=shanghai):
                result = observer.export(str(database), now=now)
        self.assertTrue(result['checkinInventoryComplete'])
        self.assertEqual([s['checkinEnabled'] for s in result['sites']], [True, False, False])
        self.assertIsNone(result['taskCompletion'])

class HarvestActivityTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("CREATE TABLE harvest_schedule_task(task TEXT,enabled INTEGER)")
        self.db.execute("CREATE TABLE harvest_schedule_result(id INTEGER,status TEXT,date_created TEXT,date_done TEXT,task_name TEXT)")
        self.db.execute("INSERT INTO harvest_schedule_task VALUES ('每日签到',1)")
        self.db.execute("INSERT INTO harvest_schedule_result VALUES (3,'SUCCESS','2026-09-30T09:00:00+08:00','2026-09-30T09:10:00+08:00','每日签到')")
        shanghai = datetime.timezone(datetime.timedelta(hours=8))
        self.timezone_patch = patch.object(observer, "ZoneInfo", return_value=shanghai)
        self.timezone_patch.start()
        self.now = datetime.datetime(2026,9,30,10,tzinfo=shanghai)
    def tearDown(self):
        self.db.close()
        self.timezone_patch.stop()
    def result(self):
        return observer.completed_daily_task(self.db,self.now,"2026-09-30")
    def test_completed(self):
        self.assertEqual(self.result()["status"],"completed")
        self.assertEqual(self.result()["activeTaskCount"],0)
    def test_older_concurrent_task_blocks_newer_success(self):
        self.db.execute("INSERT INTO harvest_schedule_result VALUES (2,'STARTED','2026-09-30T08:00:00+08:00',NULL,'每日签到')")
        self.assertEqual(self.result()["status"],"running")
    def test_new_pending_task_blocks_previous_success(self):
        self.db.execute("INSERT INTO harvest_schedule_result VALUES (4,'PENDING','2026-09-30T09:30:00+08:00',NULL,'每日签到')")
        self.assertEqual(self.result()["status"],"running")
    def test_unrelated_task_does_not_block(self):
        self.db.execute("INSERT INTO harvest_schedule_result VALUES (4,'PENDING','2026-09-30T09:30:00+08:00',NULL,'下载任务')")
        self.assertEqual(self.result()["status"],"completed")
    def test_ambiguous_schedule_is_unknown(self):
        self.db.execute("INSERT INTO harvest_schedule_task VALUES ('另一签到',1)")
        self.assertIsNone(self.result())

class HarvestScheduleTests(unittest.TestCase):
    def test_only_unique_valid_daily_schedule_is_exported(self):
        zone = datetime.timezone(datetime.timedelta(hours=8))
        now = datetime.datetime(2026, 10, 27, 8, 40, tzinfo=zone)
        conn = sqlite3.connect(':memory:')
        self.addCleanup(conn.close)
        conn.execute('CREATE TABLE harvest_schedule_task(task TEXT,enabled INTEGER,cron TEXT,timezone TEXT,args TEXT)')
        conn.execute("INSERT INTO harvest_schedule_task VALUES ('每日签到',1,'5 9 * * *','Asia/Shanghai','PRIVATE_ARGUMENTS')")
        with patch.object(observer, 'ZoneInfo', return_value=zone):
            result = observer.daily_task_schedule(conn, now, '2026-10-27')
            self.assertEqual(result, {'businessDate': '2026-10-27', 'scheduledAt': '2026-10-27T09:05:00+08:00'})
            self.assertNotIn('PRIVATE', observer.json.dumps(result))
            for cron in ['*/5 * * * *', '70 9 * * *', '5 25 * * *', '5 9 * * 1']:
                conn.execute('UPDATE harvest_schedule_task SET cron=?', (cron,))
                self.assertIsNone(observer.daily_task_schedule(conn, now, '2026-10-27'))
            conn.execute("UPDATE harvest_schedule_task SET cron='5 9 * * *'")
            conn.execute("INSERT INTO harvest_schedule_task VALUES ('另一签到',1,'5 9 * * *','Asia/Shanghai','')")
            self.assertIsNone(observer.daily_task_schedule(conn, now, '2026-10-27'))

    def test_ptkit_schedule_tables_are_detected_and_preferred(self):
        zone = datetime.timezone(datetime.timedelta(hours=8))
        now = datetime.datetime(2026, 12, 8, 9, 20, tzinfo=zone)
        with tempfile.TemporaryDirectory() as folder:
            database = Path(folder) / 'ptkit.sqlite3'
            conn = sqlite3.connect(database)
            conn.execute('CREATE TABLE mysite_mysite(mirror TEXT,nickname TEXT,user_id TEXT,username TEXT,sign_info TEXT,available INTEGER,sign_in INTEGER,latest_active TEXT)')
            conn.execute('CREATE TABLE ptkit_schedule_task(task TEXT,enabled INTEGER,cron TEXT,timezone TEXT,args TEXT)')
            conn.execute('CREATE TABLE ptkit_schedule_result(id INTEGER,task_name TEXT,status TEXT,date_created TEXT,date_done TEXT)')
            conn.execute("INSERT INTO ptkit_schedule_task VALUES ('自动签到任务',1,'5 9 * * *','Asia/Shanghai','PRIVATE_PTKIT_ARGS')")
            conn.execute("INSERT INTO ptkit_schedule_result VALUES (9,'自动签到任务','SUCCESS','2026-12-08T09:05:00+08:00','2026-12-08T09:08:00+08:00')")
            conn.execute("INSERT INTO mysite_mysite VALUES ('https://ptkit-fixture.example','fixture','7','fixture',?,1,1,'2026-12-08T09:06:00+08:00')",
                         (observer.json.dumps({'2026-12-08': {'message': '签到成功', 'created_at': '2026-12-08T09:06:00+08:00'}}),))
            # Even if legacy tables also exist, ptkit_schedule_* must win.
            conn.execute('CREATE TABLE harvest_schedule_task(task TEXT,enabled INTEGER,cron TEXT,timezone TEXT)')
            conn.execute('CREATE TABLE harvest_schedule_result(id INTEGER,task_name TEXT,status TEXT,date_created TEXT,date_done TEXT)')
            conn.execute("INSERT INTO harvest_schedule_task VALUES ('旧签到任务',1,'30 10 * * *','Asia/Shanghai')")
            conn.execute("INSERT INTO harvest_schedule_result VALUES (1,'旧签到任务','FAILURE','2026-12-08T10:30:00+08:00','2026-12-08T10:31:00+08:00')")
            conn.commit(); conn.close()
            with patch.object(observer, 'ZoneInfo', return_value=zone):
                result = observer.export(str(database), now=now)
        self.assertEqual(result['taskSchedule'], {'businessDate': '2026-12-08', 'scheduledAt': '2026-12-08T09:05:00+08:00'})
        self.assertEqual(result['taskCompletion']['resultId'], 9)
        self.assertEqual(result['taskCompletion']['status'], 'completed')
        self.assertEqual(result['sites'][0]['status'], 'signed')
        self.assertTrue(result['sites'][0]['checkinEnabled'])
        self.assertNotIn('PRIVATE_PTKIT_ARGS', observer.json.dumps(result))

    def test_active_ptkit_retry_checkin_task_blocks_concurrent_completion(self):
        zone = datetime.timezone(datetime.timedelta(hours=8))
        now = datetime.datetime(2026, 12, 12, 9, 35, tzinfo=zone)
        conn = sqlite3.connect(':memory:')
        self.addCleanup(conn.close)
        conn.execute('CREATE TABLE ptkit_schedule_task(task TEXT,enabled INTEGER,cron TEXT,timezone TEXT)')
        conn.execute('CREATE TABLE ptkit_schedule_result(id INTEGER,task_name TEXT,status TEXT,date_created TEXT,date_done TEXT)')
        conn.execute("INSERT INTO ptkit_schedule_task VALUES ('自动签到任务',1,'5 9 * * *','Asia/Shanghai')")
        conn.execute("INSERT INTO ptkit_schedule_task VALUES ('失败站点补抓补签',1,'25 9 * * *','Asia/Shanghai')")
        conn.execute("INSERT INTO ptkit_schedule_result VALUES (43,'自动签到任务','SUCCESS','2026-12-12 09:05:00','2026-12-12 09:05:14')")
        with patch.object(observer, 'ZoneInfo', return_value=zone):
            # When retry task has no active run, main schedule and completion remain normal.
            self.assertEqual(observer.daily_task_schedule(conn, now, '2026-12-12'),
                             {'businessDate': '2026-12-12', 'scheduledAt': '2026-12-12T09:05:00+08:00'})
            self.assertEqual(observer.completed_daily_task(conn, now, '2026-12-12')['status'], 'completed')
            # If the 09:25 retry task is actively running at 09:35, report running to prevent concurrent writes.
            conn.execute("INSERT INTO ptkit_schedule_result VALUES (44,'失败站点补抓补签','STARTED','2026-12-12 09:25:00',NULL)")
            running = observer.completed_daily_task(conn, now, '2026-12-12')
            self.assertEqual(running['status'], 'running')
            self.assertEqual(running['resultId'], 44)
            self.assertEqual(running['activeTaskCount'], 1)
            # Once the retry task finishes, completion resumes cleanly.
            conn.execute("UPDATE ptkit_schedule_result SET status='SUCCESS', date_done='2026-12-12 09:26:00' WHERE id=44")
            self.assertEqual(observer.completed_daily_task(conn, now, '2026-12-12')['status'], 'completed')

if __name__ == "__main__":
    unittest.main()
