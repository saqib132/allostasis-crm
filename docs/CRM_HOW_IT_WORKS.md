# Allostasis no-show CRM: how it behaves in every case

Updated 2026-12-29. Built from the live database functions and the n8n workflows CRM 0 to CRM 6.
Answer questions about this CRM using only these rules. If a situation is not covered, say so instead of guessing.
Case ids (B1, R4, ...) are stable, so you can refer to them.

## Key facts
- Who it is for: Dr. Justin Ternes (True Self Health / Allostasis Performance). Leads come from Meta ads. They either book a free consultation on Calendly, or fill in the coaching-call form on trueself.health/coaching-call and get invited to book.
- What it does: Tracks every person who books a consultation or fills in the coaching-call form, lets Justin sort form applicants into Good fit / Not a fit from Slack, finds out if they showed up, emails no-shows until they rebook, and flags real replies in Slack.
- Consultation types that create leads: Coaching consultation and Athlete alignment call (two Calendly event types). Any other Calendly event type never creates a lead.
- Where Justin is told things: Slack channel #crm-updates.
- Coaching-call form: trueself.health/coaching-call sends every submission to the n8n workflow "New Landing Page submissions". Real applicants go into the CRM as Applied, Slack gets their answers with Good fit / Not a fit buttons, and Meta gets the explore_coaching event.
- Where emails come from: Justin's Outlook inbox. Replies land there too, and he answers from Outlook himself.
- Database: Supabase. Every change goes through a database function, so the CRM website, Slack and n8n follow the exact same rules.
- Automations: Seven n8n workflows, CRM 0 to CRM 6, plus the coaching-call form workflow, on Justin’s n8n account. Supabase checks every 5 minutes for free and wakes n8n only when there is work.
- Email window: Emails only go out between 8:00am and 7:59pm in the lead’s own time zone. If their time zone is unknown, Chicago time is used.
- Current email sequence: "No-show rebook", 5 emails, starts automatically when someone becomes a No-show. Sent on day 0, 2, 4, 7 and 14, all in one email thread. Invited and Not a fit get their own sequences once Saqib switches them on; until then nothing is emailed for those stages.
- Delays: Each email’s delay counts from the email before it. The first email’s delay counts from the moment the sequence starts.
- Sequence analytics: Each sequence has an Emails / Analytics switch. Analytics shows how many people were added, replied, booked a call, showed up and became clients, which email (1st to 5th) each reply and booking came after, and a list of the people with their result. A reply or booking counts if it came while they were on the sequence or within 30 days after it ended. Every start and end is recorded from Dec 29, 2026; deleted leads drop out of the numbers.
- Lead links: Every lead has its own link (Copy link button in the lead panel). It opens the CRM straight on that lead, after sign-in.
- Claude connection (MCP): Justin and Saqib can connect Claude to the CRM (custom connector, sign-in with their CRM account, only people on the access list). Claude can look up leads and calls, log meeting notes and activity, change stages and call times, start or stop follow-up emails, edit sequences, and send emails after the user approves the exact text.

## Lead stages (in order)
- New (database key: new): Imported from Calendly history or not sorted yet. Nothing automatic happens here, and it cannot have email sequences.
- Applied (database key: applied): Filled in the coaching-call form and is waiting for Justin to decide. No emails. Slack has their answers with Good fit / Not a fit buttons.
- Invited (database key: invited): Marked a good fit. The Invited sequence (when switched on) emails them the booking link. Booking a consultation moves them to Upcoming on its own.
- Upcoming (database key: booked): Has a consultation booked. 30 minutes after the call starts, Slack asks if they showed up.
- No-show (database key: no_show): Missed the call. The "No-show rebook" emails start automatically (once per person).
- Session done (database key: attended): Made the call. Nothing automatic happens today.
- Client (database key: client): Became a paying client. Booking again never moves them out of Client.
- Not interested (database key: not_interested): Canceled their call, or said no. Nothing automatic happens today.
- Not a fit (database key: not_fit): Filled in the form but is not a fit for coaching. The Not a fit sequence (when switched on) sends them the handbook.

## Email sequence states (separate from the stage)
- Not in a sequence: No emails planned.
- Running: Emails go out on schedule.
- Paused: On hold. Keeps its place. Resume picks up where it stopped.
- Replied: The lead wrote back, so emails stopped. Waiting for Justin to choose Continue or Stop.
- Stopped: Ended early. The reason is saved: booked a call, moved stage, bounced, stopped by hand, sequence deleted, and so on.
- Finished: Every email was sent.

## Automations (n8n workflows)
- CRM 0 Error alerts. Starts when: Any CRM workflow fails. Does: Posts the workflow, step and error to Slack.
- CRM 1 Calendly booking sync. Starts when: Calendly booking or cancel. Does: Creates or updates the lead, logs reschedules, stops emails on rebook, handles cancels.
- CRM 2 No-show detector. Starts when: Woken by Supabase. Does: Asks Calendly about past calls: no-show mark, canceled, or 24h passed.
- CRM 3 Sequence sender. Starts when: Woken by Supabase. Does: Sends due emails from Outlook, skips anyone who already rebooked.
- CRM 4 Reply watcher. Starts when: New mail in Outlook (checked every 5 minutes). Does: Matches mail to leads, sorts real replies from auto-replies, stops emails, alerts Slack. Also saves emails Justin sends to leads straight from Outlook.
- CRM 5 Did they show up?. Starts when: Woken by Supabase. Does: Posts the Showed up / No-show question in Slack.
- CRM 6 Slack button clicks. Starts when: A button is clicked. Does: Applies the click in the CRM and rewrites the Slack message to say what happened.
- Form New Landing Page submissions. Starts when: Someone submits the coaching-call form. Does: Drops bots and our own tests, saves real applicants as Applied, posts their answers to Slack with Good fit / Not a fit buttons, sends explore_coaching to Meta.
- CRM 7 Send emails from the CRM. Starts when: Woken by Supabase when you click Send. Does: Sends the email from Justin's Outlook (a reply, the same thread, or a new email), then saves it on the lead's timeline. Failures go to Slack.

## Timing
- Supabase check (crm-tick): Every 5 minutes, free. Decides if CRM 2, 3 or 5 need waking.
- Outlook check (CRM 4): Every 5 minutes. Only counts as an n8n run when new mail arrived.
- Calendly bookings and cancels (CRM 1): Instant. Calendly pushes them.
- Coaching-call form: Instant. The page sends each submission straight to n8n.
- Slack button clicks (CRM 6): Instant. Slack pushes them.
- Show-up question (CRM 5): 30 minutes after the call starts. Only for calls in the last 2 days.
- Calendly no-show check (CRM 2): About 20m, 40m, 80m, 2.7h, 5.3h, 10.7h, 21h and 24h after the call. Never after 7 days.
- Assume they showed up: 24 hours after the call, if nobody answered in Slack and Calendly has no no-show mark.
- Due emails (CRM 3): Within 5 minutes of being due, inside the 8am to 7:59pm window. Up to 20 per wake, oldest first.
- Safety cap: Supabase wakes n8n at most 60 times a day and 700 times in 30 days.

## Every case

### Someone fills in the coaching-call form (Form workflow, instant; buttons by CRM 6)

F1. A new person fills in the form
- When: Their email is not in the CRM yet.
- Then: A new lead is created in Applied, with the form date saved as "Applied on". Their answers (what they want help with, when they want to start, their message) are saved on their timeline and shown in the lead panel. Ad tags (campaign, ad set, ad, source) are saved if the page address or form carried them. Meta gets the explore_coaching event with hashed email and first name, IP, browser and click ids.
- Slack (#crm-updates): Their answers and where they came from, with Good fit / Not a fit buttons.
- Timeline entry: Filled in the coaching-call form

F2. Someone already in the CRM fills in the form
- When: Their email already belongs to a lead, in any stage.
- Then: Their stage does not change. The new answers are logged on their timeline and "Applied on" is updated. Ad tags are only added if they had none. Meta still gets explore_coaching.
- Slack (#crm-updates): Their answers and current stage, no buttons.
- Timeline entry: Filled in the coaching-call form again (stage not changed)

F3. The same person submits twice within 10 minutes
- When: A second submission with the same email arrives within 10 minutes.
- Then: The repeat is ignored: no new timeline entry, no Slack message, no Meta event.

F4. Our own test, a bot, or a bad email
- When: The email is ours (any @trueself.health or @allostasisperformance.com address, or one of the Gmail addresses Justin uses), the hidden trap field is filled, the submission came from another website, or the email is not valid.
- Then: Nothing is saved and nothing goes to Meta. Our own test emails get a short Slack note. Bots and bad emails are dropped silently.
- Slack (#crm-updates): Only for our own emails: "Coaching-call form test ... received. Not added to the CRM."

F5. Justin clicks Good fit
- When: The lead is still in Applied.
- Then: They move to Invited. If an Invited sequence is switched on, it starts (it sends the booking link). If not, the Slack message says no email went out.
- Slack (#crm-updates): The message is rewritten to say who moved them and what was sent.
- Timeline entry: Moved to Invited

F6. Justin clicks Not a fit
- When: The lead is still in Applied.
- Then: They move to Not a fit. If a Not a fit sequence is switched on, it starts (it sends the handbook). If not, the Slack message says no email went out.
- Slack (#crm-updates): The message is rewritten to say who moved them and what was sent.
- Timeline entry: Moved to Not a fit

F7. A button is clicked after they already moved
- When: The lead is no longer in Applied (moved by hand, already clicked, or booked).
- Then: Nothing changes.
- Slack (#crm-updates): "Nothing changed: they are already in <stage>."

F8. An applicant books a consultation
- When: A lead in Applied, Invited or Not a fit books Coaching consultation or Athlete alignment call.
- Then: They move to Upcoming and any running sequence stops (reason: booked a call), the same as B4 and B5. From then on they count as a booking as well as a form submission.

F9. How the numbers count them
- When: Dashboard and Leads page.
- Then: Leads = everyone. Bookings = people who booked on Calendly. Form submissions = people who filled in the form (counted once per person). The date of a lead is when they booked, or when they filled in the form if they never booked. The Meta ads table has a Forms column per campaign, ad set and ad.

### You email someone from the CRM (CRM 7, a few seconds)

E1. You send a new email
- When: You click Send email on a lead you have never emailed, or pick "A new email with its own subject".
- Then: The email goes out from Justin's Outlook with your subject. Once Outlook accepts it, it is saved on their timeline and "Needs your reply" is cleared. Their Outlook thread is remembered, so their replies are matched to them and later emails can continue the same thread.
- Timeline entry: Emailed from the CRM

E2. You continue your thread with them
- When: You already emailed them before (sequence or CRM). This is the default choice.
- Then: The email is sent as a reply to the newest email in that Outlook thread, so they see one conversation. If the thread cannot be found in Outlook any more, it goes out as a new email instead.
- Timeline entry: Emailed from the CRM

E3. You reply to an email they sent
- When: You click Reply on a "Replied" or "Sent an email" entry on their timeline.
- Then: Your answer goes back as a reply to that exact email, in the same thread. If a colleague of theirs wrote it, the reply goes to that colleague.
- Timeline entry: Replied from the CRM

E4. Their follow-up emails are still running
- When: Their sequence is running, paused or replied when you send.
- Then: A tick box lets you stop their automatic emails (ticked by default when you reply to them). If ticked, the sequence stops with the reason "emailed from the CRM" once your email is sent.

E5. Sending fails
- When: Outlook refuses the email, or nothing answers for 15 minutes.
- Then: The lead panel shows it under "Emails on their way" as Not sent, with the reason. You can click Try again or Dismiss. If it timed out, check Justin's Sent folder first so it does not go twice. If n8n did not pick it up, the 5 minute check wakes it again after 2 minutes.
- Slack (#crm-updates): Email from the CRM was not sent, with the lead and the reason.

E7. Justin emails a lead straight from Outlook
- When: An email in Justin's Sent folder goes to a lead, someone in the same Outlook thread, or a colleague at their company (not Gmail or other free email). Checked every 5 minutes by CRM 4, with no extra n8n runs.
- Then: It is saved on their timeline with its subject and text, at the time it was sent. Its Outlook thread is remembered, so a reply in that thread is matched to them even from a different address. A lead can have several threads (sequence, CRM and Outlook emails) and all of them count. If it is newer than their last email to us, "Needs your reply" is cleared, and a paused or replied sequence is stopped (reason: emailed from Outlook). A running sequence keeps going. Emails the CRM sent itself (follow-ups and CRM emails) and Calendly reminders are skipped, so nothing shows twice. Emails to people not in the CRM are ignored.
- Timeline entry: Emailed from Outlook

E6. Limits
- When: Always.
- Then: Up to 10 emails a minute from the CRM. Each email is one n8n run, so 100 emails a month adds about 100 runs. Only signed-in CRM users can send.

### Someone books a call (CRM 1, instant)

B1. A new person books a consultation
- When: Their email is not in the CRM yet and they booked Coaching consultation or Athlete alignment call.
- Then: A new lead is created in Upcoming. Saved: name, email, call time, time zone, booking date, their answers to the Calendly questions. Ad source saved from the link they booked through: campaign, ad set, ad and placement (fb or ig). The raw booking is also archived for history.
- Slack (#crm-updates): None.
- Timeline entry: Booked

B2. A new person books some other event type
- When: Their email is not in the CRM and the event is not one of the two consultation types.
- Then: No lead is created. The booking is only archived.

B3. A No-show books again
- When: The lead is in No-show and books anything on Calendly.
- Then: Their emails stop right away (reason: booked a call). They move back to Upcoming with the new call time. They are counted as "won back" on the dashboard.
- Slack (#crm-updates): "No-show won back", with which email they were on when they booked.
- Timeline entry: Rebooked

B4. Someone getting emails books
- When: The lead is in any other stage, emails are running or paused, and they book.
- Then: Emails stop right away (reason: booked a call). If it is a consultation they move to Upcoming. A Client stays a Client.
- Slack (#crm-updates): "Booked while getting emails".
- Timeline entry: Booked

B5. An existing lead books a consultation again
- When: The lead is in New, Session done, Not interested or Upcoming, gets no emails, and books a consultation.
- Then: They move to Upcoming with the new call time. The show-up question resets for the new call. Their original ad source is kept. A new source is only filled in if they had none. Clicks from the CRM’s own emails never count as an ad source.
- Slack (#crm-updates): None.
- Timeline entry: Booked

B6. A Client books anything
- When: The lead is a Client.
- Then: They stay a Client. Call details are updated. Any running emails stop.
- Timeline entry: Booked (stayed client)

B7. An existing lead books a non-consultation event
- When: Not a No-show, not getting emails, and not a consultation type.
- Then: Ignored. Nothing changes.

B8. They reschedule
- When: They move their call to a new time with the Calendly reschedule link (before the call).
- Then: Calendly sends a cancel marked "rescheduled" plus a new booking. The cancel does not move them; it only adds the reason they typed. The new booking updates the call time. They stay in Upcoming. Booked on keeps the date they first booked. Their reschedule count goes up by one and the lead shows a "Rescheduled" tag (filter: Rescheduled their call). Not counted as a new booking anywhere: the dashboard dates them by the first booking, and Meta gets no second Schedule event. If they were a No-show, it counts as a rebook instead (B3), not a reschedule.
- Slack (#ads-landing-pages, Funnel Bot): "Consultation Rescheduled" with the old time, the new time and their reason (not "New Consultation Booked"). Nothing in #crm-updates.
- Timeline entry: Rescheduled the call, from the old time to the new time, how long before the call, and their reason

B10. A call is moved or booked outside Calendly
- When: Justin moved the call in his calendar, or agreed a time by text or phone. Someone uses "Change call time" / "Set call time" in the lead panel, or asks Claude to change the call time.
- Then: The lead gets the new call time, marked "set by hand, not in Calendly". If they are not in Upcoming (and not a Client), they move to Upcoming. Any follow-up emails stop. Nothing is sent. Had a call before: counts as a reschedule (count goes up, Rescheduled tag). Was a No-show: counts as a rebook (won back). No call before: counts as a booking. Slack asks "did they show up?" 30 minutes after the new time, as for any call. Their old Calendly booking is unlinked and shows as "Moved to a new time" on the Calendar. It stays active in Calendly, so Calendly may still remind them about the old time; Justin can cancel it in Calendly and that will not touch the new time. No 24-hour Calendly backup check for these calls (there is no Calendly booking to check): the Slack answer, or a stage change in the CRM, settles them. The next real Calendly booking from them takes over again.
- Timeline entry: Call moved by hand (or Rebooked / Call set by hand), from the old time to the new time, who did it, through Claude or not, and the reason

B9. The same email arrives twice at once
- When: Two bookings for one email come in at the same moment.
- Then: Only one lead is ever created. Emails are unique and not case sensitive.

### Someone cancels (CRM 1, instant)

C1. The lead cancels their call
- When: They cancel (not reschedule) while in Upcoming.
- Then: They move to Not interested (reason: canceled booking). If Not interested has an automatic sequence, it starts. Today it has none.
- Slack (#crm-updates): "Consultation canceled", with the reason they gave.
- Timeline entry: Canceled, with their reason

C2. Justin cancels the call
- When: The cancel came from Justin’s side in Calendly.
- Then: They stay in Upcoming but the call time is cleared, so Slack never asks if they showed up.
- Slack (#crm-updates): "Call canceled from your side". Send them a new time, or move them in the CRM.
- Timeline entry: Canceled (by Justin)

C3. A cancel for someone not in Upcoming
- When: The lead is in any other stage, or the booking is not in the CRM.
- Then: Nothing changes. No Slack message.

C4. A cancel the CRM missed
- When: During the no-show check (CRM 2), Calendly says the booking is canceled.
- Then: Handled like C1: moved to Not interested.

### After the call (CRM 5, CRM 2, CRM 6)

A1. Slack asks "Did they show up?"
- When: 30 minutes after the call started, the lead is still in Upcoming and has not been asked. Only calls from the last 2 days.
- Then: A Slack message with Showed up and No-show buttons is posted. If Slack fails to post, it tries again at the next 5-minute check.
- Slack (#crm-updates): "Did [name] show up?" with the call type, time (Chicago) and email.

A2. Justin clicks Showed up
- When: Button on the A1 message.
- Then: They move to Session done. The "showed up" date is recorded for the dashboard. If Session done has an automatic sequence, it starts. Today it has none.
- Slack (#crm-updates): The message is rewritten: "Marked Session done by [name]".
- Timeline entry: Stage changed (from Slack)

A3. Justin clicks No-show
- When: Button on the A1 message.
- Then: They move to No-show. The no-show date is recorded. If they never had "No-show rebook", it starts. Email 1 goes out at the next check inside their window. If they had it before, it does not restart. Justin can start or continue it from the CRM.
- Slack (#crm-updates): Rewritten: "Marked No-show... Started No-show rebook (5 emails)", or that it was not restarted.
- Timeline entry: Stage changed (from Slack)

A4. A button is clicked twice, or too late
- When: The lead is already in that stage, or was deleted.
- Then: Nothing changes.
- Slack (#crm-updates): Rewritten: "Already marked... Nothing changed" or "That lead is no longer in the CRM".

A5. A fake or outside click
- When: The click is not from Justin’s Slack workspace, or the button or lead id is not valid.
- Then: Ignored completely.

A6. Justin marks a no-show inside Calendly
- When: The next no-show check (CRM 2) sees the mark.
- Then: Same as A3: moved to No-show, emails start if they never had them.
- Slack (#crm-updates): "No-show marked in Calendly", only when emails started.

A7. Nobody answers for a day
- When: 24 hours after the call: no Slack answer and no no-show mark in Calendly.
- Then: They move to Session done automatically.
- Timeline entry: Stage changed (auto: no no-show mark after 24h)

A8. How often Calendly is checked
- When: A past call is still in Upcoming.
- Then: Checked about 20m, 40m, 80m, 2.7h, 5.3h, 10.7h, 21h and 24h after the call. The wait doubles each time to save n8n runs. No checks after 7 days.

A9. Upcoming lead with no Calendly booking
- When: Someone was moved to Upcoming by hand and has a call time but no Calendly link.
- Then: Slack still asks if they showed up. Calendly is never checked, so the 24-hour rule (A7) does not apply. Justin must answer in Slack or move them.

### Sending follow-up emails (CRM 3, woken by Supabase)

E1. When an email is due
- When: Emails are running for the lead, the send time has passed, all emails are not paused, and it is 8:00am to 7:59pm where the lead lives.
- Then: Supabase notices within 5 minutes and wakes the sender. Up to 20 emails per wake, oldest first. The rest go at the next check.

E2. Due outside their hours
- When: The send time falls at night in the lead’s time zone.
- Then: It waits and goes out soon after 8am their time.

E3. They already rebooked
- When: Right before sending, Calendly shows a future booking for their email.
- Then: The email is not sent. The booking is recorded like B3 or B4, which stops the emails.

E4. What goes in the email
- When: Every email.
- Then: {{first_name}} becomes their first name with a capital letter, or "there" if unknown. {{booking_link}} becomes a booking link: the sequence’s own link, otherwise the page they first booked on, otherwise Coaching consultation. The link fills in their name and email and carries tracking (source crm-sequence, which email it was), so a rebook from an email is never counted as an ad.

E5. Same thread or new email
- When: Each email has a setting: reply in the thread, or new email.
- Then: The first active email always starts a new thread with its own subject. Emails set to "reply" go into the newest thread as "Re: [subject]". An email set to "new email" starts a fresh thread, and later replies go into that one. If the thread was deleted from Outlook, the email goes out as a new one.

E6. After each send
- When: Outlook accepted the email.
- Then: The step is saved and the next email is scheduled: now plus that email’s delay in days. After the last email the sequence is Finished.
- Timeline entry: Email sent (step N of M)

E7. An email fails to send
- When: Outlook refuses it, for example a broken address.
- Then: Only that lead’s emails are paused. Everyone else carries on. Fix the address in the CRM, then resume them.
- Slack (#crm-updates): "An email could not be sent", with the error.

E8. Pause all emails
- When: Someone presses "Pause all emails" in the CRM.
- Then: Nothing is sent to anyone. Nobody loses their place. Bookings, replies and cancels are still tracked. On resume, anything that came due goes out at the next check, inside each lead’s hours.

E9. Editing a sequence while people are in it
- When: Justin changes the emails on the Sequences page.
- Then: Changing a delay moves the planned send times of everyone mid-sequence. Switching one email off skips it. Wording changes apply to emails not yet sent. Switching the whole sequence off holds everyone on it: nothing sends until it is switched back on. Deleting a sequence stops everyone on it (reason: sequence deleted).

E10. Call reminders (before the call)
- When: The Upcoming stage has a sequence with timing "before the call", switched on and set to start automatically.
- Then: It starts when a call is booked in Calendly, set by hand (Change call time), or a no-show rebooks. Each reminder goes a set time before the call (for example 7 days, 3 days, 1 day). Reminders whose time had already passed when they booked are skipped, and do not count in "N of M sent". Times stay between 8am and 8pm in the lead’s time zone: a time outside that moves to 8am that morning (if still 30+ minutes before the call) or 7:30pm the evening before, whichever is closer. Extra placeholders: {{call_time}} (in the lead’s time zone, e.g. Thursday, January 7 at 10:00 AM CST), {{join_link}} (their Zoom link, or "the link in your calendar invite" for calls set by hand), {{reschedule_link}} (their Calendly reschedule link). {{booking_link}} works too. All five are Insert buttons under the email. The "already rebooked" check (E3) does not apply: they are supposed to have a booking.

E11. Call reminders: reply, reschedule, cancel
- When: A lead getting call reminders replies, reschedules, cancels or leaves Upcoming.
- Then: A reply does NOT stop them. It is logged, marked "Needs your reply" and posted to Slack with a "Stop reminders" button; the rest still go. A reschedule (Calendly or by hand) restarts them for the new time, skipping any whose time has passed. Reminders stopped by hand stay stopped. They stop when the lead moves to any other stage (showed up, no-show, canceled, client), when an email bounces, when Justin cancels the call in Calendly, or when stopped by hand.

### Replies and incoming email (CRM 4, Outlook checked every 5 minutes)

R1. Which emails are looked at
- When: Any new email in Justin’s Outlook.
- Then: Mail from Justin’s own addresses and domains is skipped. Matched to a lead by: exact email first, then the email thread, then the same company domain (never gmail, yahoo and other free email domains). Mail that matches no lead is ignored and not stored.

R2. A bounce comes back
- When: A "delivery failed" style message, or from mailer-daemon.
- Then: If they were getting emails, the emails stop (reason: email bounced).
- Slack (#crm-updates): None.
- Timeline entry: Bounced

R3. An auto-reply comes back
- When: Out of office, vacation reply, ticket system, newsletter, receipt. Spotted from email headers or subject, or by AI when unsure.
- Then: Logged only. Emails keep going.
- Timeline entry: Auto-reply ignored

R4. A real reply while getting emails
- When: A person wrote it (AI decides when headers do not settle it) and emails are running or paused.
- Then: Emails stop right away (state: Replied). The lead is flagged "needs reply". AI also notes the intent: interested, not interested, question or other.
- Slack (#crm-updates): "[name] replied", the first part of their message, which email they were on, and buttons: Continue sequence, Stop for good, Mark as Client, Not interested, Open CRM.
- Timeline entry: Reply received

R5. A real email when no emails are running
- When: A person wrote it, but no sequence is running or paused.
- Then: The lead is flagged "needs reply". Nothing else changes.
- Slack (#crm-updates): None.
- Timeline entry: Email received

R6. A colleague replies
- When: Someone at the same company (same domain) writes in.
- Then: Treated as a reply for that lead. Slack shows who actually sent it.

R7. The AI check fails
- When: OpenAI is down or gives a bad answer.
- Then: The email is treated as a real reply, to be safe. Emails stop and Slack is told.

R8. The same email seen twice
- When: An email already logged shows up again.
- Then: Ignored.

### Slack reply buttons (CRM 6, on the R4 message)

S1. Continue sequence
- When: Clicked on a reply message.
- Then: Emails restart from the next unsent email, at the next check inside their hours, in the same thread. Refused with a reason if the lead has since moved stage, or every email was already sent.
- Slack (#crm-updates): Rewritten: "Continuing [sequence] from email N".

S2. Stop for good
- When: Clicked on a reply message.
- Then: Emails stop (reason: stopped by hand). The "needs reply" flag clears.
- Slack (#crm-updates): Rewritten: "Emails stopped for good".

S3. Mark as Client
- When: Clicked on a reply message.
- Then: They move to Client. Any emails stop.

S4. Not interested
- When: Clicked on a reply message.
- Then: They move to Not interested. Any emails stop.

S5. Answering the person
- When: Always.
- Then: The buttons only change what the CRM does next. Justin replies to the person from Outlook himself.

### Things done by hand in the CRM (allostasis-crm.vercel.app)

M1. Move a lead to another stage
- When: Stage menu in the lead panel, the Pipeline board, or for many selected leads at once.
- Then: Same stage: nothing happens. Any running or paused emails stop (reason: moved to [stage]). If the new stage has an automatic sequence and they never had it, it starts from email 1. If they had it before, the CRM asks: continue where they left off, start over from email 1, or send nothing. Moves from Slack or n8n never ask. They only start a sequence the person never had.
- Timeline entry: Stage changed (by who, from where)

M2. Move someone to Upcoming whose call is in the past
- When: Moved to Upcoming by hand.
- Then: The old call time is cleared so Slack does not ask about a call that already happened.

M3. Start a sequence by hand
- When: Pick a sequence in the lead panel.
- Then: Only sequences for the lead’s current stage, switched on and with at least one email. Anything running for them is replaced. Email 1 goes after its delay, as a new thread.
- Timeline entry: Sequence started

M4. Pause, resume, continue, stop
- When: Buttons in the lead panel.
- Then: Pause: only when running. Resume: sends anything overdue at the next check. Continue: after Replied, Stopped or Paused, picks up at the next unsent email. Stop: ends the emails and clears "needs reply".

M5. Mark handled
- When: After Justin has answered a reply.
- Then: Clears the "needs reply" flag. Emails are not touched.
- Timeline entry: Marked handled

M6. Log a meeting, call, email or message
- When: Something happened outside the CRM.
- Then: Added to the timeline with date, direction and outcome. Optional tick box stops their emails at the same time.
- Timeline entry: Meeting / call / email / message logged

M7. Delete a lead
- When: Delete in the lead panel, after a warning.
- Then: Permanent. The lead, timeline and saved Calendly bookings are removed and emails stop. If they book again later they come back as a fresh lead.

M8. Import Calendly history
- When: Run once to bring in past bookings.
- Then: Each past person becomes one lead in New with their full booking, cancel and no-show history. Nothing automatic runs for imported leads. Existing leads are only linked, never duplicated.

M9. Dashboard and filters
- When: Any time.
- Then: Every number on the dashboard opens the Leads page already filtered to those people. The Filters button opens a side panel: stage, source, campaign, ad set, ad, booked dates and what happened. Leads are dated by when they booked. "Showed up" also counts anyone who later became a Client.

M10. Who can use the CRM
- When: Signing in.
- Then: Only approved accounts can read or change anything. The database itself blocks everyone else, even with the website’s public key.

### Settings and sequences (Settings and Sequences pages)

T1. Stages
- When: Settings page.
- Then: Add, rename and reorder stages. Every screen updates live. The six built-in stages can be renamed but not deleted, because the automations use them. A stage can be deleted only when nobody is in it and it has no sequences. New can never have sequences.

T2. One automatic sequence per stage
- When: Turning on "start automatically" for a sequence.
- Then: Any other automatic sequence for that stage is switched to manual.

T3. Writing emails
- When: Sequences page.
- Then: Each email has a delay in days (from the email before), subject, body, on/off, and reply-in-thread or new-email. Placeholders: {{first_name}} and {{booking_link}}. The preview shows exactly what the lead will see. Call reminder sequences (Upcoming) instead ask "Send before the call" in days or hours, counted back from the call time, and also offer {{call_time}}, {{join_link}} and {{reschedule_link}}.

### Behind the scenes and safety (Supabase and CRM 0)

X1. The 5-minute check
- When: Every 5 minutes, in Supabase, at no cost.
- Then: Wakes CRM 3 if an email is due, CRM 5 if a show-up question is due, CRM 2 if a past call needs a Calendly check. If nothing is due, n8n is not touched. This keeps the CRM well under 1,500 of the 2,500 monthly n8n runs.

X2. Safety cap
- When: Supabase has already woken n8n 60 times today or 700 times in 30 days.
- Then: It stops waking n8n until the count drops. The CRM shows a warning instead of quietly using up runs.

X3. "Email sending is not working" warning
- When: Shown at the top of the CRM.
- Then: The 5-minute check has not run for 15 minutes, or emails have been due for 20 minutes and the sender has not picked them up, or the safety cap was hit.

X4. A workflow breaks
- When: Any CRM workflow fails with an error.
- Then: CRM 0 posts the workflow, the step and the error to Slack, so nothing fails silently.
- Slack (#crm-updates): "CRM automation failed".

X5. Not built yet
- When: Known gaps today.
- Then: Marking a no-show inside Calendly from the Slack button is switched off (Calendly permission missing). The CRM and Slack are the source of truth. Bounces stop emails but do not post to Slack.
