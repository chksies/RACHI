#!/usr/bin/env python3
"""RACHI: a rule-based job application log.

Reads emails the agent has collected (JSON), decides what each one is with fixed
phrase rules, and keeps one row per application. Standard library only. It makes
no network calls and writes just the data file you name plus a CSV next to it.

  tracker.py add     --data jobs.json --emails new.json [--sweep]
  tracker.py unseen  --data jobs.json --ids ID [ID ...] [--sweep]
  tracker.py show    --data jobs.json [--status open|all|applied|...]
  tracker.py set     --data jobs.json --id 3 [--company X] [--role X] [--status S] [--date YYYY-MM-DD]
  tracker.py resolve --data jobs.json --email ID --status S [--company X] [--role X]
  tracker.py dismiss --data jobs.json --email ID

emails JSON: [{"id": "...", "date": "2026-01-31", "from": "Name <a@b.com>",
               "subject": "...", "body": "..."}]
"""
import argparse
import csv
import json
import os
import re
import sys
from datetime import date, datetime
from email.utils import parsedate_to_datetime

STATUSES = ["applied", "interviewing", "offer", "rejected", "withdrawn"]
TERMINAL = {"rejected", "offer", "withdrawn"}
RANK = {"applied": 0, "interviewing": 1, "offer": 2, "rejected": 3, "withdrawn": 3}
KIND_TO_STATUS = {"confirmation": "applied", "interview": "interviewing", "rejection": "rejected"}

# Applicant tracking systems: their mail is job mail, and their domain is never the employer.
ATS_DOMAINS = [
    "lever.co", "ashbyhq.com", "myworkday.com", "greenhouse-mail.io", "greenhouse.io", "icims.com",
    "smartrecruiters.com", "workable.com", "bamboohr.com", "hibob.com", "trakstar.com",
    "dayforce.com", "adp.com",
]
NON_EMPLOYER = re.compile(
    r"^(gmail|googlemail|outlook|hotmail|yahoo|lever|ashbyhq|myworkday|workday|greenhouse|greenhouse-mail|"
    r"icims|dayforce|ceridian|clearcompany|adp|workable|smartrecruiters|taleo|oraclecloud|successfactors|"
    r"bamboohr|jobvite|hibob|breezy|recruitee|jazzhr|teamtailor|ultipro|trakstar|sonichire|linkedin|"
    r"indeed|glassdoor|ziprecruiter|wellfound|sendgrid|mailchimp|amazonses)$"
)
JOB_BOARDS = {"linkedin", "indeed", "glassdoor", "ziprecruiter", "wellfound"}

# (strong, weak). One strong phrase is decisive; weak ones only add up.
PHRASES = {
    "rejection": (
        ["moving forward with other candidates", "move forward with other candidates", "not moving forward",
         "won't be moving forward", "will not be moving forward", "unable to proceed", "unable to move forward",
         "not be proceeding", "will not be proceeding", "regret to inform you", "decided not to proceed",
         "decided to pursue other candidates", "decided not to move forward", "not to move forward with your",
         "not moving forward with your", "we will not be moving forward", "position has been filled"],
        ["other candidates", "not selected", "unfortunately", "not be able to offer"],
    ),
    "confirmation": (
        ["thank you for applying", "thanks for applying", "thank you for your application",
         "thank you for your interest in", "we have received your application", "received your application",
         "received your job application", "your application was sent to", "application received",
         "application confirmation", "successfully submitted", "application submitted"],
        ["we received your application", "your application is under review", "under review"],
    ),
    "interview": (
        ["invite you to interview", "invitation to interview", "interview invitation", "schedule an interview",
         "schedule a call", "phone screen", "next steps", "coding assessment", "coding challenge",
         "online assessment", "take-home", "book a time", "your availability"],
        ["interview", "assessment"],
    ),
    "status": (
        ["application status", "status update", "progress update", "your application update",
         "update on your application"],
        ["under review"],
    ),
}
PROMO = [re.compile(p, re.I) for p in (
    r"\bsale\b", r"\b\d{1,2}% off\b", r"\bpromo(?:tion|tional)?s?\b", r"\bdiscount\b", r"\bcoupon\b",
    r"\bfree shipping\b", r"\blimited[- ]time\b")]
CHORE = re.compile(r"security code|verification code|verify your email|reset your password", re.I)
NOREPLY = re.compile(r"no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply", re.I)

# Subject templates, most specific first: (pattern, names of the captured groups).
SUBJECT_TEMPLATES = [
    (re.compile(r"^application received\s*[—–-]\s*(.+?)\s+at\s+(.+?)\s*$", re.I), ("role", "company")),
    (re.compile(r"^application received for\s+(.+?)\s+at\s+(.+?)\s*$", re.I), ("role", "company")),
    (re.compile(r"(?:thank you|thanks) for applying (?:to|for) the\s+(.+?)\s+(?:role|position) at\s+(.+?)\s*!?\s*$", re.I),
     ("role", "company")),
    (re.compile(r"^your application for\s+(.+)\s+at\s+(.+?)\s*$", re.I), ("role", "company")),
    (re.compile(r"^an update on your application to\s*(.+?)\s+[-–—]\s+(.+)$", re.I), ("company", "role")),
    (re.compile(r"your application was sent to\s+(.+?)\s*$", re.I), ("company",)),
    (re.compile(r"^application to\s+(.+?)\s+(?:was\s+)?successfully submitted", re.I), ("company",)),
    (re.compile(r"^([^|]+?)\s*\|\s*(?:application(?: confirmation)?|thank you for applying!?)\s*\|\s*(.+)$", re.I),
     ("company", "role")),
    (re.compile(r"[Tt]hank you for applying at\s+([A-Z]{2}-[A-Z]{2}-.+?)\s*$"), ("location",)),
    (re.compile(r"thank you for applying at\s+(.+?)\s*!?\s*$", re.I), ("company",)),
    (re.compile(r"thanks for your interest in\s+(.+?)\s*(?:,|!|$)", re.I), ("company",)),
    (re.compile(r"thank you for your application to\s+(.+?)\s*$", re.I), ("company",)),
    (re.compile(r"thank you for applying for\s+(.+?)\s*$", re.I), ("role",)),
    (re.compile(r"(?:thank you|thanks) for (?:your )?(?:applying|application)\s+(?:to|with)\s+(.+?)\s*!?\s*$", re.I),
     ("company",)),
    (re.compile(r"update on your application to\s*(.+?)\s*$", re.I), ("company",)),
]
# Body templates, used only when the subject and sender name no company.
BODY_TEMPLATES = [
    (re.compile(r"appl(?:ying|ication) (?:for|to) the (.{3,120}?) (?:position|role|opportunity) at ([A-Z][^.!,\n]{1,50}?)\s*[.!,]"),
     ("role", "company")),
    (re.compile(r"(?:applying|applied) (?:to|for) the (?:role|position) of (.{3,150}?) at ([A-Z][^.!,\n]{1,40}?)\s*[.!,]"),
     ("role", "company")),
    (re.compile(r"[Yy]our application (?:to|for) (?:the )?(.{3,120}?) at ([A-Z][^.!,\n]{1,50}?)\s*[.!,\n]"),
     ("role", "company")),
    (re.compile(r"confirm that (.{2,80}?) has received your (?:job )?application"), ("company",)),
    (re.compile(r"interest in ([A-Z][\w&'’.-]*(?: [A-Z&][\w&'’.-]*){0,4})(?= and (?:the|our|look)|[.!,])"), ("company",)),
    (re.compile(r"here at ([A-Z][\w&-]+)"), ("company",)),
]
SUFFIXES = re.compile(
    r"\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|software|technologies|technology|group|canada|usa)\b\.?")


# ---------- reading an email ----------

def split_sender(sender):
    """'CAE Careers <cae@x.com>' -> ('CAE Careers', 'cae', 'x.com')."""
    m = re.match(r'^\s*"?([^"<]*?)"?\s*<([^@>]+)@([^>]+)>\s*$', sender)
    if m:
        return m.group(1).strip(), m.group(2).strip(), m.group(3).strip().lower()
    m = re.match(r"^\s*<?([^@\s<]+)@([^\s>]+)>?\s*$", sender)
    if m:
        return "", m.group(1), m.group(2).lower()
    return sender.strip(), "", ""


def classify(email):
    """Return confirmation, rejection, interview, status or noise."""
    subject = email["subject"].lower().replace("’", "'")
    body = email["body"].lower().replace("’", "'")
    if CHORE.search(subject):
        return "noise"
    from_ats = any(d in email["from"].lower() for d in ATS_DOMAINS)
    best, best_score, rejection_strong = "noise", 0, False
    for kind, (strong, weak) in PHRASES.items():
        score = sum((6 if p in subject else 0) + (3 if p in body else 0) for p in strong)
        score += sum((2 if p in subject else 0) + (1 if p in body else 0) for p in weak)
        if kind == "rejection":
            rejection_score = score
            rejection_strong = any(p in subject or p in body for p in strong)
        if score > best_score:
            best, best_score = kind, score
    # Rejection letters often open with "thank you for applying", so a decisive phrase wins.
    if rejection_strong:
        best, best_score = "rejection", rejection_score
    if best != "noise":
        templated = any(t.search(email["subject"]) for t, _ in SUBJECT_TEMPLATES)
        local = split_sender(email["from"])[1]
        bonus = (1 if NOREPLY.search(local) else 0) + (2 if from_ats else 0) + (4 if templated else 0)
        penalty = 2 if "unsubscribe" in body else 0
        penalty += 2 * sum(1 for p in PROMO if p.search(subject) or p.search(body))
        if best_score + bonus - penalty < 2 and not from_ats:
            return "noise"
    if best == "noise" and from_ats:
        return "status"
    return best


def clean_company(raw):
    """'Stripe Recruiting Team' -> 'Stripe'."""
    s = re.split(r"\s\|\s", raw)[0]
    s = re.sub(r"\(.*?\)", " ", s)
    s = re.sub(r"@\s*\w+", " ", s)
    s = re.sub(r"['’]s\s+(hiring|recruiting)\s+team", " ", s, flags=re.I)
    s = re.sub(r"workday\.?admin", " ", s, flags=re.I)
    s = re.sub(r"\b(careers?|recruiting|recruitment|talent( acquisition)?|hiring|jobs?|team|hr|human resources|"
               r"no-?reply|notifications?|workday|admin)\b", " ", s, flags=re.I)
    s = re.sub(r'["“”]', "", s)
    s = re.sub(r"(?:\s+&|\s+and)\s*$", "", s, flags=re.I)
    s = re.sub(r"[\s\-–—,.:!|]+$", "", s)
    s = re.sub(r"^[\s\-–—,.:!|]+", "", s)
    return re.sub(r"\s{2,}", " ", s).strip()


def usable_company(raw):
    """Clean a candidate; return '' when it is really a job title, plus any role split off it."""
    s = clean_company(raw or "")
    m = re.match(r"^(?:the\s+)?(.+?)\s+(?:role|position|opening)\s+at\s+(.+)$", s, re.I)
    if m:
        return clean_company(m.group(2)), m.group(1)
    title = len(s) > 60 or re.match(r"^(?:the|our|a|an)\s.*\b(position|role|opening|opportunity)\b", s, re.I)
    return ("" if title else s), None


def domain_company(sender):
    labels = split_sender(sender)[2].split(".")
    label = labels[-2] if len(labels) >= 2 else ""
    return "" if not label or NON_EMPLOYER.match(label) else label[0].upper() + label[1:]


def looks_like_person(sender):
    """'Jane Doe <jane@acme.com>' is a person writing for Acme, not a company."""
    name, local, _ = split_sender(sender)
    words = clean_company(name).split()
    if not 2 <= len(words) <= 3 or not domain_company(sender):
        return False
    if any(re.match(r"^(inc|llc|ltd|limited|corp|corporation|co|gmbh|plc|group|systems|technologies)\.?$", w, re.I)
           for w in words):
        return False
    address = re.sub(r"[^a-z]", "", local.lower())
    letters = [re.sub(r"[^a-z]", "", w.lower()) for w in words]
    return any(len(x) >= 3 and x in address for x in letters)


def sender_company(sender):
    if looks_like_person(sender):
        return ""
    name = clean_company(split_sender(sender)[0])
    return name if len(name) >= 2 and name.lower() not in JOB_BOARDS else ""


def workday_company(sender):
    _, local, domain = split_sender(sender)
    if domain.endswith("myworkday.com") and re.match(r"^[a-z0-9-]{2,}$", local, re.I) \
            and not re.search(r"workday|reply", local, re.I):
        return local[0].upper() + local[1:]
    return ""


def first_match(templates, text):
    for pattern, names in templates:
        m = pattern.search(text)
        if m:
            return dict(zip(names, m.groups()))
    return {}


def parse(email):
    """Company from: subject, sender name, body sentence, Workday address, sender domain."""
    found = first_match(SUBJECT_TEMPLATES, email["subject"])
    role, location = found.get("role"), found.get("location")
    company, split_role = usable_company(found.get("company"))
    role = role or split_role
    if not company:
        company = sender_company(email["from"])
    if not company:
        body = first_match(BODY_TEMPLATES, re.sub(r"\s+", " ", email["body"]))
        company, split_role = usable_company(body.get("company"))
        if company:
            role = role or body.get("role") or split_role
    company = company or workday_company(email["from"]) or domain_company(email["from"])
    if not company:
        return None
    if role:
        role = re.sub(r"\s+[-–—]\s+" + re.escape(company) + r".*$", "", role.strip(), flags=re.I).strip() or None
    return {"company": company, "role": role, "location": location}


# ---------- matching and updating ----------

def company_key(company):
    s = company.lower().replace("&", " and ")
    s = re.sub(r"[^\w\s]|_", " ", s)
    s = SUFFIXES.sub(" ", s)
    return re.sub(r"\s+", " ", s).strip()


def keys_of(app):
    return [company_key(app["company"])] + app.get("aliases", [])


def find_existing(data, company, role):
    """Same company and same (or unknown) role. A different known role is a second application."""
    key = company_key(company)
    for app in reversed(data["applications"]):
        if key in keys_of(app):
            if not app["role"] or not role or app["role"].strip().lower() == role.strip().lower():
                return app
    return None


def named_in(data, text):
    """Applications whose company (or old name) appears as whole words in the text, longest first."""
    hay = " %s " % company_key(text)
    hits = []
    for app in data["applications"]:
        lengths = [len(k) for k in keys_of(app) if k and " %s " % k in hay]
        if lengths:
            hits.append((max(lengths), app["id"], app))
    return [h[2] for h in sorted(hits, key=lambda h: (h[0], h[1]), reverse=True)]


def next_status(current, incoming):
    """A late confirmation never undoes a rejection; a rejection never downgrades an offer."""
    if incoming in ("rejected", "withdrawn"):
        return current if current == "offer" else incoming
    if current in ("rejected", "withdrawn"):
        return "offer" if incoming == "offer" else current
    return incoming if RANK[incoming] > RANK[current] else current


def new_app(data, company, role, location, status, applied, day):
    app = {"id": data["next_id"], "company": company, "aliases": [], "role": role, "location": location,
           "status": status, "date_applied": applied, "last_update": day, "email_ids": [], "notes": []}
    data["next_id"] += 1
    data["applications"].append(app)
    return app


def note(app, email_id, day, line):
    app["notes"].append("%s %s" % (day, line))
    app["last_update"] = max(app["last_update"] or day, day)
    if email_id and email_id not in app["email_ids"]:
        app["email_ids"].append(email_id)


def queue(data, email, kind, why):
    data["review"].append({"id": email["id"], "date": email["date"], "from": email["from"],
                           "subject": email["subject"], "kind": kind, "why": why})
    data["seen"][email["id"]] = kind
    return "review", None


def sweep_one(data, email):
    """Second pass: only move open applications the sender or subject names. Never creates."""
    named = [a for a in named_in(data, email["from"] + " " + email["subject"]) if a["status"] not in TERMINAL]
    kind = classify(email)
    if not named or kind not in ("rejection", "interview"):
        data["checked"][email["id"]] = kind
        return "ignored", None
    target = named[0] if len(named) == 1 else None
    if not target:
        text = (email["subject"] + " " + email["body"]).lower()
        by_role = [a for a in named if a["role"] and a["role"].lower() in text]
        target = by_role[0] if len(by_role) == 1 else None
    if not target:
        return queue(data, email, kind, "several open applications could match")
    target["status"] = next_status(target["status"], KIND_TO_STATUS[kind])
    note(target, email["id"], email["date"], "%s: %s" % (kind, email["subject"]))
    data["seen"][email["id"]] = kind
    return "updated", target


def process_one(data, email):
    kind = classify(email)
    if kind == "noise":
        data["seen"][email["id"]] = kind
        return "noise", None
    parsed = parse(email)
    if parsed:
        app = find_existing(data, parsed["company"], parsed["role"])
    else:
        hits = named_in(data, email["from"] + " " + email["subject"])
        app = hits[0] if hits else None
    if app:
        if kind != "status":
            app["status"] = next_status(app["status"], KIND_TO_STATUS[kind])
        if parsed:
            app["role"] = app["role"] or parsed["role"]
            app["location"] = app["location"] or parsed["location"]
        if kind == "confirmation" and not app["date_applied"]:
            app["date_applied"] = email["date"]
        outcome = "updated"
    elif parsed and kind in KIND_TO_STATUS:
        app = new_app(data, parsed["company"], parsed["role"], parsed["location"], KIND_TO_STATUS[kind],
                      email["date"] if kind == "confirmation" else None, email["date"])
        outcome = "created"
    else:
        return queue(data, email, kind, "no company could be named")
    note(app, email["id"], email["date"], "%s: %s" % (kind, email["subject"]))
    data["seen"][email["id"]] = kind
    return outcome, app


# ---------- files ----------

def load(path):
    data = {"next_id": 1, "applications": [], "seen": {}, "checked": {}, "review": []}
    if os.path.exists(path):
        with open(path, encoding="utf-8-sig") as f:
            data.update(json.load(f))
    return data


def cell(value):
    """Stop a spreadsheet from running text taken from an email as a formula."""
    text = "" if value is None else str(value)
    return "'" + text if text[:1] in ("=", "+", "-", "@") else text


def save(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=1, ensure_ascii=False)
    os.replace(tmp, path)
    columns = ["id", "company", "role", "status", "date_applied", "last_update", "location"]
    csv_path = os.path.splitext(path)[0] + ".csv"
    with open(csv_path, "w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(columns)
        for app in data["applications"]:
            writer.writerow([cell(app.get(c)) for c in columns])


def day_of(value):
    text = str(value or "").strip()
    if re.match(r"^\d{4}-\d{2}-\d{2}", text):
        return datetime.strptime(text[:10], "%Y-%m-%d").date().isoformat()
    try:
        return parsedate_to_datetime(text).date().isoformat()
    except (TypeError, ValueError, IndexError):
        return date.today().isoformat()


def brief(app):
    return {k: app[k] for k in ("id", "company", "role", "status", "date_applied", "last_update")}


def counts(data):
    return {s: sum(1 for a in data["applications"] if a["status"] == s) for s in STATUSES}


# ---------- commands ----------

def cmd_add(data, args):
    with open(args.emails, encoding="utf-8-sig") as f:
        raw = json.load(f)
    emails = [{"id": str(e["id"]), "date": day_of(e.get("date")), "from": e.get("from") or "",
               "subject": e.get("subject") or "", "body": e.get("body") or ""} for e in raw]
    result = {"created": [], "updated": [], "review": [], "noise": 0, "ignored": 0, "already_seen": 0}
    for email in sorted(emails, key=lambda e: e["date"]):
        if email["id"] in data["seen"] or (args.sweep and email["id"] in data["checked"]):
            result["already_seen"] += 1
            continue
        outcome, app = (sweep_one if args.sweep else process_one)(data, email)
        if outcome in ("noise", "ignored"):
            result[outcome] += 1
        elif outcome == "review":
            result["review"].append({"email": email["id"], "from": email["from"], "subject": email["subject"]})
        else:
            result[outcome].append(brief(app))
    result["totals"] = counts(data)
    return result


def cmd_show(data, args):
    wanted = args.status
    apps = [brief(a) for a in data["applications"]
            if wanted == "all" or a["status"] == wanted or (wanted == "open" and a["status"] not in TERMINAL)]
    dates = [a["last_update"] for a in data["applications"] if a["last_update"]]
    return {"applications": apps, "totals": counts(data), "review": data["review"],
            "newest_email": max(dates) if dates else None}


def cmd_set(data, args):
    app = next((a for a in data["applications"] if a["id"] == args.id), None)
    if not app:
        sys.exit("No application with id %s" % args.id)
    changes = []
    if args.company and args.company.strip() != app["company"]:
        old = company_key(app["company"])
        if old and old not in app["aliases"]:
            app["aliases"].append(old)  # later mail under the old name still lands on this row
        changes.append("company was " + app["company"])
        app["company"] = args.company.strip()
    for field, value in (("role", args.role), ("status", args.status), ("date_applied", args.date)):
        if value is not None:
            value = day_of(value) if field == "date_applied" and value else (value.strip() or None)
            changes.append("%s -> %s" % (field, value))
            app[field] = value
    if changes:
        note(app, None, date.today().isoformat(), "edited: " + "; ".join(changes))
    return {"updated": brief(app)}


def cmd_resolve(data, args):
    item = next((r for r in data["review"] if r["id"] == args.email), None)
    if not item:
        sys.exit("That email is not waiting for review")
    company = (args.company or "").strip()
    if not company:
        hits = named_in(data, item["from"] + " " + item["subject"])
        parsed = parse({"from": item["from"], "subject": item["subject"], "body": ""})
        company = hits[0]["company"] if hits else (parsed or {}).get("company", "Unknown")
    role = (args.role or "").strip() or None
    app = find_existing(data, company, role)
    if app:
        app["role"] = app["role"] or role
    else:
        app = new_app(data, company, role, None, args.status,
                      item["date"] if args.status == "applied" else None, item["date"])
    app["status"] = args.status  # the user's choice overrides the automatic ordering
    note(app, item["id"], item["date"], "filed by hand: " + item["subject"])
    data["review"].remove(item)
    return {"filed": brief(app)}


def cmd_dismiss(data, args):
    before = len(data["review"])
    data["review"] = [r for r in data["review"] if r["id"] != args.email]
    return {"dismissed": before - len(data["review"])}


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="Rule-based job application log")
    sub = parser.add_subparsers(dest="command", required=True)
    commands = {name: sub.add_parser(name) for name in ("add", "unseen", "show", "set", "resolve", "dismiss")}
    for p in commands.values():
        p.add_argument("--data", required=True)
    commands["add"].add_argument("--emails", required=True)
    commands["add"].add_argument("--sweep", action="store_true")
    commands["unseen"].add_argument("--ids", nargs="+", required=True)
    commands["unseen"].add_argument("--sweep", action="store_true")
    commands["show"].add_argument("--status", default="open", choices=["open", "all"] + STATUSES)
    commands["set"].add_argument("--id", type=int, required=True)
    commands["set"].add_argument("--company")
    commands["set"].add_argument("--role")
    commands["set"].add_argument("--status", choices=STATUSES)
    commands["set"].add_argument("--date")
    commands["resolve"].add_argument("--email", required=True)
    commands["resolve"].add_argument("--status", required=True, choices=STATUSES)
    commands["resolve"].add_argument("--company")
    commands["resolve"].add_argument("--role")
    commands["dismiss"].add_argument("--email", required=True)
    args = parser.parse_args()

    data = load(args.data)
    if args.command == "unseen":
        known = set(data["seen"]) | (set(data["checked"]) if args.sweep else set())
        out = {"unseen": [i for i in args.ids if i not in known]}
    elif args.command == "show":
        out = cmd_show(data, args)
    else:
        handler = {"add": cmd_add, "set": cmd_set, "resolve": cmd_resolve, "dismiss": cmd_dismiss}
        out = handler[args.command](data, args)
        save(args.data, data)
    print(json.dumps(out, indent=1, ensure_ascii=False))


if __name__ == "__main__":
    main()
