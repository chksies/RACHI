# Agensi listing: paste these into agensi.io/dashboard/submit

This file is not part of the ZIP.

**ZIP:** rachi-job-application-tracker.zip

**Name:** RACHI Job Application Tracker

**Summary:**
Turns the job mail in your inbox into one up-to-date list of where you applied, who wants an interview and who said no.

**What it does:**
- Logs every application confirmation it finds as one row per company and role
- Marks rejections and interview invites, including ones sent from a person's own address
- Asks you about any email it cannot place instead of guessing
- Keeps a spreadsheet file you can open and correct

**Who it's for:**

| Who | What they get | A request to try |
|---|---|---|
| Students applying for internships | One list instead of hundreds of emails | "Build a tracker of everything I applied to in the last 90 days" |
| Active job seekers | What changed since last time | "Did anyone reject me or invite me to interview this week?" |

**Description:**

## The problem
After a few dozen applications, your inbox is the only record of where you applied, and rejections and interview invites get buried in it.

## How it works
Your agent searches your email for job mail. A script then decides what each message is with fixed phrase rules, finds the company and role, and updates one row per application. The same mail always gives the same result. A late "thank you for applying" does not undo a rejection.

## Use cases
Starting a tracker from mail you already have, a weekly catch-up, and checking which applications are still open.

## Known limitations
The rules are written for English email. Offers and withdrawals are not detected, so you tell your agent and it records them. An unusual email format may need your answer about which company it is. It updates when you ask, not by itself.

**Categories:** HR & Recruiting, Productivity, Workflow Automation

**Requires:**
- Access to your email, such as a Gmail connector
- Python 3.8 or newer

**Needs access to:** Gmail

**Price:** Free
