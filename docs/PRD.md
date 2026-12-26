# CareCircle: product requirements

Updated December 26, 2026. Student project with made-up patients.

## The problem

When a family shares the care of one person, the details are spread out. The medicine list is on paper, test results are in a PDF, and each relative knows something different. In an emergency nobody has everything in one place.

## Who it is for

| Person | Needs | Must not be able to |
|---|---|---|
| Primary caregiver | Everything about the patient, and control over who can see it | Open another family's patient |
| Co-caregiver | Log medicines, notes and tasks | Change who has access |
| Family member | Follow along | See insurance details or full notes |
| Nurse | Record care for several patients | Change medicines or export records |
| Doctor | See the patients who invited them | See any other patient |

## What it does

1. Turns a medical PDF or photo into a summary, tasks and dates, and always keeps the original.
2. Keeps medicines, appointments, notes, vitals and tasks for each patient.
3. Gives each person a role for each patient.
4. Makes an emergency card with a private link that can be cancelled.
5. Answers questions about the patient's own record. A message that sounds like an emergency gets a fixed 911 or 988 reply, and the AI is not asked.

## Rules it must never break

1. Nobody sees a patient they were not invited to.
2. It never invents medical text. If a file cannot be read or the AI fails, it says so.
3. It never tells anyone to change a medicine without asking a doctor or pharmacist.
4. One person's file or request must not stop the app for everyone else.

## How we know it works

| Question | Result | How it was checked |
|---|---|---|
| Does anyone see another person's data when 50 people work at once? | 0 of 4,000 replies | `npm run stress`, one laptop, demo mode |
| Would that check notice a mistake? | Yes. With the separation broken on purpose, 485 of 1,000 replies leaked | Same test, broken on purpose |
| Can one heavy PDF hold everyone up? | Others wait under 0.1 seconds. Before, 3 seconds | Five 28 KB files that each open into 8 MB of text |
| Does it notice emergency messages? | 32 of 33, with 1 false alarm in 25 normal messages | 58 made-up messages, written by the same person as the rules |

## Not done yet

- Sign-up does not check that a person owns their email address.
- "Delete account" signs a person out, but does not delete the saved record.
- The database rules for several patients (`0006`) have not been run on a live database.
- No caregiver has tested it yet.
- It is not ready for real medical data, and it makes no claim about any health privacy law.

## Next

1. Talk to real caregivers, then choose features from what they say.
2. Make account deletion real.
3. Check email addresses at sign-up.
