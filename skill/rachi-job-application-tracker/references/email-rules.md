# Email rules, for agents that cannot run the script

`scripts/tracker.py` applies these automatically. Use this page only when you cannot run code.

## What kind of email is it?

Check in this order.

1. **Not job mail:** security codes, email verification, password resets, marketing.
2. **Rejection:** any one of these settles it, even if the email also says "thank you for applying": "moving forward with other candidates", "not moving forward", "won't be moving forward", "unable to proceed", "unable to move forward", "not be proceeding", "regret to inform you", "decided not to proceed", "decided not to move forward", "decided to pursue other candidates", "position has been filled". The word "unfortunately" alone is not enough, because confirmations use it too.
3. **Interview:** "invite you to interview", "interview invitation", "schedule an interview", "schedule a call", "phone screen", "next steps", "coding assessment", "coding challenge", "online assessment", "take-home", "book a time", "your availability". The word "interview" alone is weak: job sites send newsletters that use it.
4. **Confirmation:** "thank you for applying", "thank you for your application", "we have received your application", "your application was sent to", "application received", "successfully submitted", "application submitted".
5. **Status update:** "application status", "status update", "update on your application". Add a note; do not change the status.

## Which company is it?

Take the first of these that names one.

1. The subject, for example "Application Received: Designer at Acme" or "Your application was sent to Acme".
2. The sender's display name, without words like Careers, Recruiting, Hiring Team or HR.
3. A sentence in the body, such as "your application for the Designer role at Acme".
4. For `myworkday.com`, the part of the address before the `@`.
5. The sender's own web domain.

Never use the domain of an applicant tracking system (Lever, Ashby, Workday, Greenhouse, iCIMS, SmartRecruiters, Workable, BambooHR, HiBob, Trakstar, Dayforce, ADP) or a job board as the company. A person writing from a company's domain names the company, not themselves. A job title is not a company. If nothing names one, ask the user.

## Which row?

Match on company name, ignoring case, punctuation and endings like Inc, LLC, Ltd or Corp. A different job title at the same company is a separate application.
