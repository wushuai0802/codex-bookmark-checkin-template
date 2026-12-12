"""Read only Harvest's non-secret identity fields and today's check-in evidence."""
import datetime
import json
import re
import sqlite3
import sys
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo


def classify(message):
    if re.search(r'签到失败|簽到失敗|check.?in fail|sign.?in fail', message, re.I):
        return 'failed'
    if re.search(r'未签到|未簽到|not signed|not checked', message, re.I):
        return 'not_signed'
    if re.search(r'已签到|已簽到|重复操作|already.*(?:signed|checked)', message, re.I):
        return 'already_signed'
    if re.fullmatch(r'您今天已经在其他地方签到了哦[！!。]?', message.strip()):
        return 'already_signed'
    if re.search(r'签到成功|簽到成功|check.?in success', message, re.I):
        return 'signed'
    # Site-specific positive receipts observed in Harvest's daily sign_info.
    if re.search(r'^成功[,，].*已连续签到\d+天', message):
        return 'signed'
    if re.search(r'今日签到排名.*这是您的第\d+次签到.*本次签到获得', message):
        return 'signed'
    return 'unknown'


_SCHEDULE_TABLE_PAIRS = (
    ('ptkit_schedule_task', 'ptkit_schedule_result'),
    ('harvest_schedule_task', 'harvest_schedule_result'),
)


def resolve_schedule_tables(conn):
    """Detect ptkit-go schedule tables first, falling back to legacy go-harvest tables."""
    existing = {
        row[0]
        for row in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name IN ('ptkit_schedule_task','ptkit_schedule_result',"
            "'harvest_schedule_task','harvest_schedule_result')"
        ).fetchall()
    }
    for task_table, result_table in _SCHEDULE_TABLE_PAIRS:
        if task_table in existing and result_table in existing:
            return task_table, result_table
    for task_table, _ in _SCHEDULE_TABLE_PAIRS:
        if task_table in existing:
            return task_table, None
    return None, None


def completed_daily_task(conn, now, day):
    try:
        task_table, result_table = resolve_schedule_tables(conn)
        if not task_table or not result_table:
            return None
        tasks = conn.execute(f"SELECT task FROM {task_table} WHERE enabled=1 AND task LIKE '%签到%'").fetchall()
        if len(tasks) != 1:
            return None
        retry_tasks = [
            item[0]
            for item in conn.execute(
                f"SELECT task FROM {task_table} WHERE enabled=1 AND task LIKE '%补签%'"
            ).fetchall()
            if item[0] and item[0] != tasks[0][0]
        ]
        watched_tasks = [tasks[0][0], *retry_tasks]
        placeholders = ','.join('?' for _ in watched_tasks)
        active_row = conn.execute(
            f"SELECT COUNT(*), MAX(id) FROM {result_table} WHERE task_name IN ({placeholders}) "
            "AND UPPER(status) IN ('PENDING','STARTED','RECEIVED','PROGRESS','RETRY')",
            watched_tasks,
        ).fetchone()
        active = active_row[0] if active_row else 0
        row = conn.execute(
            f'SELECT id,status,date_created,date_done FROM {result_table} '
            'WHERE task_name=? ORDER BY id DESC LIMIT 1', (tasks[0][0],)
        ).fetchone()
        if active:
            running_id = active_row[1]
            running_meta = conn.execute(
                f'SELECT id,date_created FROM {result_table} WHERE id=?', (running_id,)
            ).fetchone() if running_id is not None else None
            return {'resultId': running_meta[0] if running_meta else (row[0] if row else None),
                    'status': 'running',
                    'startedAt': running_meta[1] if running_meta else (row[2] if row else None),
                    'completedAt': None, 'activeTaskCount': active,
                    'activityCoverage': 'recorded_results'}
        if not row:
            return None
        started = datetime.datetime.fromisoformat(row[2])
        ended = datetime.datetime.fromisoformat(row[3])
        if started.tzinfo is None:
            started = started.replace(tzinfo=ZoneInfo('Asia/Shanghai'))
        if ended.tzinfo is None:
            ended = ended.replace(tzinfo=ZoneInfo('Asia/Shanghai'))
        if (started.astimezone(ZoneInfo('Asia/Shanghai')).date().isoformat() != day
                or ended.astimezone(ZoneInfo('Asia/Shanghai')).date().isoformat() != day
                or ended < started or ended > now):
            return None
        return {'resultId': row[0], 'status': 'completed' if str(row[1] or '').upper() == 'SUCCESS' else 'failed',
                'activeTaskCount': 0, 'activityCoverage': 'recorded_results',
                'startedAt': started.isoformat(), 'completedAt': ended.isoformat()}
    except (sqlite3.OperationalError, ValueError, TypeError, AttributeError):
        return None


def daily_task_schedule(conn, now, day):
    """Expose a unique verified daily schedule, never its arguments."""
    try:
        task_table, _ = resolve_schedule_tables(conn)
        if not task_table:
            return None
        rows = conn.execute(f"SELECT cron,timezone FROM {task_table} WHERE enabled=1 AND task LIKE '%签到%'").fetchall()
        if len(rows) != 1:
            return None
        cron, timezone = rows[0]
        if not timezone:
            return None
        match = re.fullmatch(r'(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*', str(cron or '').strip())
        if not match or int(match[1]) > 59 or int(match[2]) > 23:
            return None
        zone = ZoneInfo(str(timezone))
        scheduled = now.astimezone(zone).replace(hour=int(match[2]), minute=int(match[1]), second=0, microsecond=0)
        if scheduled.astimezone(ZoneInfo('Asia/Shanghai')).date().isoformat() != day:
            return None
        return {'businessDate': day, 'scheduledAt': scheduled.isoformat()}
    except (sqlite3.OperationalError, ValueError, TypeError, KeyError):
        return None


def export(db_path, now=None):
    now = now or datetime.datetime.now(ZoneInfo('Asia/Shanghai'))
    now = now.astimezone(ZoneInfo('Asia/Shanghai'))
    day = now.date().isoformat()
    conn = sqlite3.connect('file:' + db_path + '?mode=ro', uri=True, timeout=5)
    conn.execute('PRAGMA query_only=ON')
    columns = {row[1] for row in conn.execute('PRAGMA table_info(mysite_mysite)')}
    ownership_columns = {'available', 'sign_in'}.issubset(columns)
    ownership_select = ',available,sign_in' if ownership_columns else ',NULL,NULL'
    activity_select = ',latest_active' if 'latest_active' in columns else ',NULL'
    rows = conn.execute('SELECT mirror,nickname,user_id,username,sign_info' + ownership_select + activity_select + ' FROM mysite_mysite').fetchall()
    task_completion = completed_daily_task(conn, now, day)
    task_schedule = daily_task_schedule(conn, now, day)
    conn.close()
    sites = []
    inventory_complete = ownership_columns
    for mirror, name, uid, username, raw, available, sign_in, latest_active in rows:
        flags_known = type(available) in (int, bool) and available in (0, 1) and type(sign_in) in (int, bool) and sign_in in (0, 1)
        if not flags_known:
            inventory_complete = False
        url = urlsplit(mirror or '')
        if url.scheme != 'https' or not url.hostname or url.username or url.password:
            if not flags_known or available and sign_in:
                inventory_complete = False
            continue
        try:
            activity = datetime.datetime.fromisoformat(latest_active)
            if activity.tzinfo is None:
                activity = activity.replace(tzinfo=ZoneInfo('Asia/Shanghai'))
            latest_active = activity.isoformat()
        except (ValueError, TypeError):
            latest_active = None
        try:
            records = json.loads(raw or '{}')
            if not isinstance(records, dict):
                records = {}
        except (ValueError, TypeError):
            records = {}
        receipt_days = []
        for key in records:
            if re.fullmatch(r'\d{4}-\d{2}-\d{2}', key) and key <= day:
                try:
                    receipt_days.append(datetime.date.fromisoformat(key).isoformat())
                except ValueError:
                    pass
        try:
            record = records.get(day) or {}
            message = str(record.get('message') or record.get('info') or '')
            stamp = datetime.datetime.fromisoformat(record.get('created_at', ''))
            if stamp.tzinfo is None:
                stamp = stamp.replace(tzinfo=ZoneInfo('Asia/Shanghai'))
            valid = stamp.astimezone(ZoneInfo('Asia/Shanghai')).date().isoformat() == day and stamp <= now
        except (ValueError, TypeError, AttributeError):
            valid = False
        status = classify(message) if valid else 'unknown'
        sites.append({
            'origin': 'https://' + url.netloc, 'displayName': str(name or '')[:80],
            'username': str(username or '')[:80], 'userId': str(uid or '')[:40],
            **({'checkinEnabled': bool(available and sign_in)} if flags_known else {}),
            'latestActive': latest_active, 'lastReceiptDay': max(receipt_days, default=None),
            'status': status, 'observedAt': stamp.isoformat() if valid else None,
            'evidence': {'source': 'harvest', 'authoritative': status in ('signed', 'already_signed'),
                         'summary': 'Harvest 当日签到回执' if status in ('signed', 'already_signed')
                         else 'Harvest 当日明确未签到记录' if status == 'not_signed'
                         else 'Harvest 当日失败记录' if status == 'failed'
                         else 'Harvest 暂无可确认的今日签到记录'}
        })
    return {'schemaVersion': 1, 'source': 'harvest', 'businessDate': day,
            'generatedAt': now.isoformat(), 'taskCompletion': task_completion, 'taskSchedule': task_schedule,
            'checkinInventoryComplete': inventory_complete, 'sites': sites}


if __name__ == '__main__':
    print(json.dumps(export(sys.argv[1]), ensure_ascii=True))
