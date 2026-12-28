#!/usr/bin/env python3
"""
The simulator cache pre-warmer's host half.

It drives notify-expiries' `sim_cache_prewarm` job one step at a time, city by city, so a
city's first simulator run already finds the geocoder's answers for its addresses in the
shared cache (app_private.sim_geocode_answers). Checking addresses is what makes a first
run slow; routing legs is not (since /table), so no leg is prepared here (26.12.2026). The
job is stateless; this wrapper keeps the state between steps and paces them.

The owner's one worry is the box, so this file is mostly about what it does NOT do:

  - nothing unless SIM_PREWARM_ENABLED is exactly `true` in the environment's .env;
  - nothing against another environment than the one named on the command line;
  - never two calls at once, and never two runs at once (a lock in its state directory);
  - nothing while the box is busy: before every call it reads the load per CPU, the
    available memory, the free swap, the swap rate and the free disk, waits and asks
    again a few times, and otherwise ends the run (`deferred`), to try again next hour;
  - a pause between calls and between cities, and a deadline per run;
  - a stop after three failed calls in a row.

Per city it asks the job for the city's list (the first labels the page asks about, in
the page's own order: sim-address-order.ts, shared with the browser), keeps it, then asks
the job to check it in batches of 50, one batch per call, from the first to the last. The
state is the list and the index of the next batch, written after every batch, so a run
that ends early continues at that batch. A city is done when its last batch is.

Only counts and codes reach the log: a city is the first eight hex digits of its hash.

Installed and scheduled on the host by hand, like otp-housekeeping (HANDOFF.md). A release
does not ship this file. The cron entry is ONE line in /etc/cron.d/el-professor-sim-prewarm,
because cron does not join a line ending in a backslash:

  17 20-23,0-5 * * * root nice -n 19 ionice -c3 /usr/bin/python3 -I /srv/PRO/deploy/sim-cache-prewarm.py production 2>&1 | logger -t el-professor-sim-prewarm

At night only: a batch the geocoder refuses (rate limited, slow) ends the run, so a person
using the simulator always comes first, but the night is when nobody is.

Exit codes: 0 ran, was off, deferred, already running, reached its deadline or found
nothing to do; 1 three failed calls in a row; 2 a configuration it refuses.

Python 3 standard library only.
"""

import fcntl
import hashlib
import http.client
import json
import math
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

ENVIRONMENTS = {
    'staging': ('/srv/PRO-staging/deploy', 'ya-mobility-staging'),
    'production': ('/srv/PRO/deploy', 'ya-mobility'),
}
JOB = 'sim_cache_prewarm'
FUNCTION_PATH = '/functions/v1/notify-expiries'
USER_AGENT = 'el-professor-sim-prewarm'

# The geocode function's own limits for one call (geocode-core.ts).
GEOCODE_BATCH = 50
MAX_LABEL = 200

FAILURE_LIMIT = 3
HTTP_TIMEOUT_SECONDS = 90
MAX_RESPONSE_BYTES = 64 * 1024 * 1024
# 2 since 26.12.2026: the state is the list and the next batch. Version 1 (the rungs) marked
# a city done after its first size, so every version 1 file is read as a reset.
PROGRESS_VERSION = 2
STATUSES = ('warming', 'done', 'refused', 'deferred')

# name: (default, kind). Every one is read from the environment's .env, prefixed SIM_PREWARM_.
SETTINGS = {
    'PAUSE_SECONDS': ('3', 'number'),
    'CITY_PAUSE_SECONDS': ('60', 'number'),
    'BUSY_WAIT_SECONDS': ('120', 'number'),
    'BUSY_RETRIES': ('3', 'count'),
    'MAX_LOAD_PER_CPU': ('0.6', 'number'),
    'MIN_MEM_AVAILABLE_MB': ('4096', 'number'),
    'MIN_SWAP_FREE_MB': ('2048', 'number'),
    'SWAP_SAMPLE_SECONDS': ('5', 'number'),
    'MAX_SWAP_PAGES_PER_SECOND': ('256', 'number'),
    'MIN_DISK_FREE_GB': ('50', 'number'),
    'MAX_RUN_MINUTES': ('50', 'number'),
    'MAX_CITIES_PER_RUN': ('1', 'positive'),
    'RECHECK_DAYS': ('30', 'number'),
    # Phase B serves a row for 90 days and replaces only a row older than that, so a
    # re-warm before day 91 would read the old rows as cached and refresh nothing.
    'REWARM_DAYS': ('91', 'number'),
}
NUMBER = re.compile(r'^\d+(\.\d+)?$')
COUNT = re.compile(r'^\d+$')
REASON = re.compile(r'^[a-z_]{1,40}$')
CONTROL = re.compile(r'[\x00-\x1f\x7f]')


class Refused(Exception):
    """A configuration this wrapper will not run with (exit 2)."""


class Stop(Exception):
    """The run ends here, with an outcome and an exit code."""

    def __init__(self, outcome, code=0, **fields):
        super().__init__(outcome)
        self.outcome = outcome
        self.code = code
        self.fields = fields


class CallFailed(Exception):
    """One call that did not give a usable answer."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


# ---------------------------------------------------------------------------- configuration

def read_env_file(path):
    """deploy.sh's env_value for every key at once: the last KEY= line wins, CR removed."""
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            text = handle.read()
    except OSError:
        raise Refused('env_missing')
    except UnicodeDecodeError:
        raise Refused('env_unreadable')
    values = {}
    for line in text.split('\n'):
        if line.startswith('#') or '=' not in line:
            continue
        key, value = line.split('=', 1)
        values[key] = value.replace('\r', '')
    return values


def read_settings(env):
    settings = {}
    for name, (default, kind) in SETTINGS.items():
        raw = env.get('SIM_PREWARM_' + name, default)
        if kind == 'number':
            if not NUMBER.match(raw):
                raise Refused('setting_' + name.lower())
            settings[name] = float(raw)
        else:
            if not COUNT.match(raw) or (kind == 'positive' and int(raw) < 1):
                raise Refused('setting_' + name.lower())
            settings[name] = int(raw)
    settings['DISK_PATH'] = env.get('SIM_PREWARM_DISK_PATH', '/') or '/'
    return settings


def endpoint(public_url):
    """The job's URL. The service key never travels in the clear to another machine."""
    try:
        # urlsplit itself refuses some values (an unclosed IPv6 bracket: 'https://[abc').
        parts = urllib.parse.urlsplit(public_url.strip())
        host = parts.hostname or ''
    except ValueError:
        raise Refused('public_url')
    if parts.username or parts.password or parts.query or parts.fragment or not host:
        raise Refused('public_url')
    if parts.scheme == 'https':
        pass
    elif parts.scheme == 'http' and host in ('127.0.0.1', 'localhost'):
        pass
    else:
        raise Refused('public_url')
    return public_url.strip().rstrip('/') + FUNCTION_PATH


# ---------------------------------------------------------------------------- the box

class Box:
    """Reads the box before every call and says whether it is too busy for one."""

    def __init__(self, settings, proc_root):
        self.settings = settings
        self.proc = proc_root
        self.last_swap = None  # (pages, monotonic time)
        try:
            self.cpus = max(1, len(os.sched_getaffinity(0)))
        except (AttributeError, OSError):
            self.cpus = max(1, os.cpu_count() or 1)

    def _read(self, name):
        with open(os.path.join(self.proc, name), 'r', encoding='ascii') as handle:
            return handle.read()

    def _meminfo(self):
        fields = {}
        for line in self._read('meminfo').splitlines():
            key, _, rest = line.partition(':')
            words = rest.split()
            if words and COUNT.match(words[0]):
                fields[key.strip()] = int(words[0])
        return fields

    def _swap_pages(self):
        try:
            text = self._read('vmstat')
        except FileNotFoundError:
            return None
        pages = {}
        for line in text.splitlines():
            words = line.split()
            if len(words) == 2 and COUNT.match(words[1]):
                pages[words[0]] = int(words[1])
        if 'pswpin' not in pages or 'pswpout' not in pages:
            return None
        return pages['pswpin'] + pages['pswpout']

    def _swapping(self):
        pages = self._swap_pages()
        if pages is None:
            return False
        now = time.monotonic()
        if self.last_swap is None:
            # The first reading of the run: a short sample of its own.
            time.sleep(self.settings['SWAP_SAMPLE_SECONDS'])
            before, since = pages, now
            pages = self._swap_pages()
            now = time.monotonic()
            if pages is None:
                return False
        else:
            before, since = self.last_swap
        self.last_swap = (pages, now)
        delta = max(0, pages - before)
        return delta > self.settings['MAX_SWAP_PAGES_PER_SECOND'] * max(now - since, 1.0)

    def busy(self):
        """The first reason the box is too busy, or None. What cannot be read counts as busy."""
        s = self.settings
        try:
            load = float(self._read('loadavg').split()[0])
        except (OSError, ValueError, IndexError):
            return 'load'
        if not math.isfinite(load) or load / self.cpus > s['MAX_LOAD_PER_CPU']:
            return 'load'
        try:
            mem = self._meminfo()
        except OSError:
            return 'memory'
        if 'MemAvailable' not in mem or mem['MemAvailable'] / 1024 < s['MIN_MEM_AVAILABLE_MB']:
            return 'memory'
        if mem.get('SwapTotal', 0) > 0 and mem.get('SwapFree', 0) / 1024 < s['MIN_SWAP_FREE_MB']:
            return 'swap'
        try:
            if self._swapping():
                return 'swapping'
        except OSError:
            return 'swapping'
        try:
            free = shutil.disk_usage(s['DISK_PATH']).free
        except OSError:
            return 'disk'
        if free / (1024 ** 3) < s['MIN_DISK_FREE_GB']:
            return 'disk'
        return None


# ---------------------------------------------------------------------------- answers

def is_int(value, minimum=0):
    return isinstance(value, int) and not isinstance(value, bool) and value >= minimum


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def is_label(value):
    """A label the geocode step takes, as the job says it answers only those."""
    return (isinstance(value, str) and value.strip() != '' and len(value) <= MAX_LABEL
            and not CONTROL.search(value))


def is_labels(value):
    """A city's list: at least one label, each once."""
    return (isinstance(value, list) and len(value) > 0 and all(is_label(v) for v in value)
            and len(set(value)) == len(value))


GEOCODE_COUNTS = ('asked', 'cached', 'located', 'unlocated', 'stored')


def readable(step, answer, sent):
    """Whether an `ok: true` answer has the shape the next step needs."""
    if step == 'plan':
        cities = answer.get('cities')
        return isinstance(cities, list) and all(isinstance(c, str) and c for c in cities)
    if step == 'pool':
        return is_int(answer.get('found')) and is_labels(answer.get('labels'))
    if step == 'geocode':
        return (all(is_int(answer.get(k)) for k in GEOCODE_COUNTS)
                and answer['asked'] == len(sent['labels']))
    return False


def reason_of(answer):
    reason = answer.get('reason')
    return reason if isinstance(reason, str) and REASON.match(reason) else 'unknown'


def _refuse_constant(name):
    raise ValueError(name)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


# ---------------------------------------------------------------------------- state

def write_json_atomically(directory, name, value):
    fd, tmp = tempfile.mkstemp(dir=directory, prefix='.tmp-', suffix='.part')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            json.dump(value, handle, ensure_ascii=True, separators=(',', ':'))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, os.path.join(directory, name))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json(path):
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            return json.load(handle, parse_constant=_refuse_constant)
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return False


def valid_progress(p):
    if not isinstance(p, dict) or p.get('v') != PROGRESS_VERSION or p.get('status') not in STATUSES:
        return False
    if not is_int(p.get('next_batch')):
        return False
    for key in ('done_at', 'refused_at', 'deferred_at', 'failed_at'):
        if p.get(key) is not None and not is_number(p.get(key)):
            return False
    return True


def fresh_progress():
    return {'v': PROGRESS_VERSION, 'status': 'warming', 'next_batch': 0,
            'done_at': None, 'refused_at': None, 'deferred_at': None, 'failed_at': None}


class City:
    """One city's files: progress, and its list once fetched."""

    def __init__(self, state_dir, name):
        self.dir = state_dir
        self.name = name
        self.key = hashlib.sha256(name.encode('utf-8')).hexdigest()
        self.tag = self.key[:8]
        self.progress_file = self.key + '.json'
        self.labels_file = self.key + '.labels.json'
        # What version 1 kept (the pool with its points, one line per geocoded batch).
        self.old_files = (self.key + '.pool.json', self.key + '.kept.jsonl')

    def load_progress(self):
        """(progress or None, whether the file was there but could not be used)."""
        p = read_json(os.path.join(self.dir, self.progress_file))
        if p is None:
            return None, False
        if p is False or not valid_progress(p):
            return None, True
        return p, False

    def save_progress(self, progress):
        write_json_atomically(self.dir, self.progress_file, progress)

    def load_labels(self):
        p = read_json(os.path.join(self.dir, self.labels_file))
        if isinstance(p, dict) and is_int(p.get('found')) and is_labels(p.get('labels')):
            return p['labels']
        return None

    def save_labels(self, found, labels):
        write_json_atomically(self.dir, self.labels_file, {'found': found, 'labels': labels})

    def forget(self):
        for name in (self.labels_file,) + self.old_files:
            try:
                os.unlink(os.path.join(self.dir, name))
            except FileNotFoundError:
                pass


# ---------------------------------------------------------------------------- the run

class Run:
    def __init__(self, env_name, url, key, settings, state_dir, box):
        self.env = env_name
        self.url = url
        self.key = key
        self.s = settings
        self.state = state_dir
        self.box = box
        self.started = time.monotonic()
        self.deadline = self.started + settings['MAX_RUN_MINUTES'] * 60
        self.calls = 0
        self.failures = 0
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())

    def log(self, **fields):
        print(' '.join(['sim-prewarm', self.env] + ['%s=%s' % (k, v) for k, v in fields.items()]), flush=True)

    # -- before every call

    def check_deadline(self, extra=0.0):
        if time.monotonic() + extra >= self.deadline:
            raise Stop('deadline')

    def wait_for_the_box(self):
        retries = self.s['BUSY_RETRIES']
        for attempt in range(retries + 1):
            reason = self.box.busy()
            if reason is None:
                return
            if attempt == retries:
                raise Stop('deferred', reason=reason)
            self.check_deadline(self.s['BUSY_WAIT_SECONDS'])
            time.sleep(self.s['BUSY_WAIT_SECONDS'])

    def before_call(self):
        if self.calls > 0:
            self.check_deadline(self.s['PAUSE_SECONDS'])
            time.sleep(self.s['PAUSE_SECONDS'])
        self.check_deadline()
        self.wait_for_the_box()

    # -- one call

    def post(self, body):
        data = json.dumps(body, ensure_ascii=True, separators=(',', ':')).encode('ascii')
        request = urllib.request.Request(self.url, data=data, method='POST', headers={
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + self.key,
            'User-Agent': USER_AGENT,
        })
        self.calls += 1
        try:
            with self.opener.open(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
                status = response.status
                raw = response.read(MAX_RESPONSE_BYTES + 1)
                # What the reply declared and did not send: read(n) answers a body cut short
                # quietly, so a cut reply that is still whole JSON would pass for an answer.
                missing = response.length
        except urllib.error.HTTPError as error:
            error.close()
            raise CallFailed('http_%d' % error.code)
        except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException):
            # HTTPException: a reply cut inside a chunk (IncompleteRead), or not HTTP at all
            # (BadStatusLine). It is neither an OSError nor a ValueError.
            raise CallFailed('unreachable')
        if status != 200 or len(raw) > MAX_RESPONSE_BYTES:
            raise CallFailed('http_%d' % status if status != 200 else 'too_large')
        if missing:
            raise CallFailed('incomplete')
        try:
            answer = json.loads(raw.decode('utf-8'), parse_constant=_refuse_constant)
        except (ValueError, RecursionError):
            # RecursionError: a body nested past Python's limit ('[' 200 000 times). It is not a ValueError.
            raise CallFailed('unreadable')
        if not isinstance(answer, dict) or not isinstance(answer.get('ok'), bool):
            raise CallFailed('unreadable')
        return answer

    def ask(self, body, city=None, handled=()):
        """One step, asked again after a failed call; three failed calls in a row end the run.

        Returns the answer when it is a readable `ok: true`, or a refusal whose reason the
        caller handles (in `handled`)."""
        body = dict(body, job=JOB)
        while True:
            self.before_call()
            try:
                answer = self.post(body)
                if answer['ok'] is True:
                    if not readable(body['step'], answer, body):
                        raise CallFailed('unreadable')
                elif reason_of(answer) not in handled:
                    raise CallFailed(reason_of(answer))
            except CallFailed as failed:
                self.failures += 1
                fields = {'step': body['step'], 'failed': self.failures, 'reason': failed.reason}
                if city is not None:
                    fields = dict(city=city.tag, **fields)
                self.log(**fields)
                if self.failures >= FAILURE_LIMIT:
                    raise Stop('failed', code=1, step=body['step'], reason=failed.reason)
                continue
            self.failures = 0
            return answer

    # -- choosing the city

    def choose(self, cities):
        now = time.time()
        candidates = []
        for index, name in enumerate(cities):
            city = City(self.state, name)
            progress, corrupt = city.load_progress()
            if corrupt:
                self.log(city=city.tag, state='reset')
            if progress is None:
                candidates.append(((1, index), city, None))
                continue
            status = progress['status']
            if status == 'warming' and progress['failed_at'] is None:
                candidates.append(((0, index), city, progress))
            elif status == 'deferred' or progress['failed_at'] is not None:
                since = progress['failed_at'] if progress['failed_at'] is not None else progress['deferred_at'] or 0
                candidates.append(((2, since), city, progress))
            elif status == 'done' and now - (progress['done_at'] or 0) >= self.s['REWARM_DAYS'] * 86400:
                candidates.append(((3, progress['done_at'] or 0), city, None))
            elif status == 'refused' and now - (progress['refused_at'] or 0) >= self.s['RECHECK_DAYS'] * 86400:
                candidates.append(((3, progress['refused_at'] or 0), city, None))
        candidates.sort(key=lambda c: c[0])
        return [(city, progress) for _, city, progress in candidates]

    # -- one city

    def warm(self, city, progress):
        if progress is None:
            # A new city, a corrupt state, a re-warm or a recheck: from the start.
            city.forget()
            progress = fresh_progress()
        progress['failed_at'] = None
        try:
            self._warm(city, progress)
        except Stop as stop:
            if stop.outcome == 'failed':
                progress['failed_at'] = time.time()
                city.save_progress(progress)
            raise

    def _warm(self, city, progress):
        labels = city.load_labels()
        if labels is None:
            labels = self._fetch_list(city, progress)
            if labels is None:
                return
        batches = [labels[i:i + GEOCODE_BATCH] for i in range(0, len(labels), GEOCODE_BATCH)]
        if progress['next_batch'] > len(batches):
            # A state that does not belong to this list: check it again from the start.
            progress['next_batch'] = 0
        while progress['next_batch'] < len(batches):
            self._check_batch(city, progress, batches)
        progress.update(status='done', done_at=time.time(), deferred_at=None)
        city.save_progress(progress)
        self.log(city=city.tag, status='done', labels=len(labels), batches=len(batches))

    def _fetch_list(self, city, progress):
        """The city's list from the job, kept for the next runs; None when the city is parked."""
        answer = self.ask({'step': 'pool', 'city': city.name}, city,
                          handled=('too_few_addresses', 'city_not_found', 'pool_unavailable', 'pool_too_large'))
        if answer['ok'] is not True:
            reason = reason_of(answer)
            found = answer.get('found') if is_int(answer.get('found')) else None
            if reason == 'pool_unavailable':
                progress.update(status='deferred', deferred_at=time.time())
            else:
                progress.update(status='refused', refused_at=time.time())
            city.save_progress(progress)
            fields = {'city': city.tag, 'step': 'pool', 'refused': reason}
            if found is not None:
                fields['found'] = found
            self.log(**fields)
            return None
        labels = answer['labels']
        # The fresh progress first: a run stopped between the two writes leaves a state at
        # batch 0 with no list, which asks for the list again. The other order left the old
        # batch index beside the new list, and the new list's first batches were never asked.
        city.forget()
        progress.clear()
        progress.update(fresh_progress())
        city.save_progress(progress)
        city.save_labels(answer['found'], labels)
        self.log(city=city.tag, step='pool', found=answer['found'], labels=len(labels))
        return labels

    def _check_batch(self, city, progress, batches):
        """One batch, then the index of the next one written down before anything else."""
        index = progress['next_batch']
        answer = self.ask({'mode': 'send', 'step': 'geocode', 'labels': batches[index]}, city,
                          handled=('cache_off', 'geocoder_failed', 'store_failed'))
        position = '%d/%d' % (index + 1, len(batches))
        if answer['ok'] is not True:
            reason = reason_of(answer)
            if reason == 'cache_off':
                raise Stop('cache_off')
            # The geocoder is busy (a person may be using the simulator) or the cache could
            # not keep the answers: give way now and ask this batch again next run.
            progress.update(status='deferred', deferred_at=time.time())
            city.save_progress(progress)
            self.log(city=city.tag, step='geocode', batch=position, refused=reason)
            raise Stop('deferred', reason=reason)
        progress['next_batch'] = index + 1
        city.save_progress(progress)
        self.log(city=city.tag, step='geocode', batch=position,
                 **{k: answer[k] for k in GEOCODE_COUNTS})

    def main(self):
        answer = self.ask({'step': 'plan'})
        cities = answer['cities']
        self.log(step='plan', cities=len(cities))
        chosen = self.choose(cities)
        if not chosen:
            raise Stop('idle')
        warmed = 0
        for city, progress in chosen[:self.s['MAX_CITIES_PER_RUN']]:
            if warmed > 0:
                self.check_deadline(self.s['CITY_PAUSE_SECONDS'])
                time.sleep(self.s['CITY_PAUSE_SECONDS'])
            self.warm(city, progress)
            warmed += 1
        raise Stop('ok', cities=warmed)


def open_state(env_name):
    state = os.environ.get('SIM_PREWARM_STATE_DIR') or os.path.join('/var/lib/el-professor-sim-prewarm', env_name)
    os.makedirs(state, mode=0o700, exist_ok=True)
    os.chmod(state, 0o700)
    fd = os.open(os.path.join(state, 'lock'), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return state, None
    return state, fd


def main(argv):
    if len(argv) != 1 or argv[0] not in ENVIRONMENTS:
        print('sim-prewarm: usage: sim-cache-prewarm.py staging|production', file=sys.stderr)
        return 2
    env_name = argv[0]
    default_dir, project = ENVIRONMENTS[env_name]
    deploy_dir = os.environ.get('SIM_PREWARM_DEPLOY_DIR') or default_dir

    try:
        env = read_env_file(os.path.join(deploy_dir, '.env'))
        if env.get('PROJECT_NAME') != project:
            raise Refused('project_name')
        if env.get('SIM_PREWARM_ENABLED') != 'true':
            print('sim-prewarm %s outcome=off' % env_name, flush=True)
            return 0
        settings = read_settings(env)
        url = endpoint(env.get('PUBLIC_URL', ''))
        key = env.get('SERVICE_ROLE_KEY', '')
        if not key:
            raise Refused('service_role_key')
    except Refused as refused:
        print('sim-prewarm %s refused=%s' % (env_name, refused), file=sys.stderr, flush=True)
        return 2

    state, lock = open_state(env_name)
    if lock is None:
        print('sim-prewarm %s outcome=already_running' % env_name, flush=True)
        return 0
    try:
        os.nice(max(0, 19 - os.nice(0)))
    except OSError:
        pass

    run = Run(env_name, url, key, settings, state, Box(settings, os.environ.get('SIM_PREWARM_PROC_ROOT') or '/proc'))
    try:
        run.main()
        stop = Stop('ok')
    except Stop as stopped:
        stop = stopped
    run.log(outcome=stop.outcome, **stop.fields, calls=run.calls,
            seconds=int(time.monotonic() - run.started))
    os.close(lock)
    return stop.code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
