---
title: How the self-healing loop works
---

# How the self-healing loop works

*A plain-English guide for anyone who wants to understand what this project does and why it is safe,
without reading code. For the hands-on version, open the
[interactive walkthrough](heal-loop-walkthrough.html). For the technical details, see the
[README](https://github.com/harigovindarajan/self-healing-loop#readme).*

## The problem

Automated tests check a website the way a person would: open a page, click a button, check that
the right thing appears. To find the button, a test uses a **locator**, a short description such as
"the button named Restart Test" or "the element with the label *wpm*".

Websites change all the time. A designer renames a button, a developer restructures a page. The
site still works, but the test can no longer find what it is looking for, so it fails. Someone then
has to work out why the test failed, find the new name, fix the test, and check the fix. Across a
large test suite this happens every week, and it is slow, dull work.

Worse, a failing test does not say *why* it failed. The same red mark can mean "the button was
renamed", "the site was slow", or "the site is genuinely broken". Treating a real bug as a renamed
button would hide the bug.

## What the loop does

The loop watches a test suite run. When a test fails, it:

1. **Collects the evidence**: the error, a recording of the page at the moment it failed, and
   any errors the site itself reported.
2. **Works out why it failed**, sorting the failure into one of five kinds (below).
3. **Fixes only the safe kind**: a renamed or moved element. It finds the new name on the page,
   updates the test's locator, and runs the test three times to prove the fix works.
4. **Checks the fix against strict safety rules**, then proposes it as a change that **a person
   must approve**. It never applies a change on its own.
5. **Remembers the outcome**, so the next time the same thing happens it can fix it faster and
   more cheaply.

Every other kind of failure is passed to the right person with the evidence attached.

## The five kinds of failure

| Kind | What it means | Real example from our runs | What the loop does |
|---|---|---|---|
| **Locator drift** | The site renamed or moved something; the site still works. | The Restart button lost its old name and is now found by its label "Restart Test". | **Fixes it**, then asks a person to approve. |
| **Timing flake** | The site was slow once; the test passes when run again. | The word list loaded late; on the second try the test passed. | Sets the test aside (quarantine) so it stops blocking work, and records it. |
| **Real regression** | The site is genuinely broken; the test is right. | The site showed 24 words when 25 were asked for. | **Stops the build** and alerts a person. Never touches the test. |
| **Environment** | Something around the site failed, such as the server or network. | The server answered "503 Service Unavailable" for the word list. | Files a ticket for whoever runs the infrastructure. |
| **Data** | The site received data it could not use. | The word list failed the site's own integrity check. | Files a ticket for whoever owns the data. |

## How it decides: rules first, AI second

The loop decides in two steps.

**Step 1: heuristics.** A *heuristic* is a rule of thumb, a quick check that needs no AI. For
example: "the test passed when it was run again, so it was probably a timing flake", or "the site
reported a 503 error, so it is an environment problem". Each rule gives a **confidence score**
between 0 and 1. If the score is high enough (0.85 or more), the decision is made right there:
fast, free and predictable.

**Step 2: an AI model, only when unsure.** If no rule is confident enough, a small AI model
running on our own machine reads the error and the test and gives its verdict. For the harder job
of writing a fix when nothing obvious is on the page, a second model can propose one. Every fix,
whoever proposed it, must still pass the three test runs and the safety rules.

## Finding the fix

For a renamed element, the loop looks at the page **exactly as the test saw it when it failed**.
Playwright, the testing tool, records each step of a test, so the loop can rebuild that exact page
instead of reloading the site. This matters: some pages, such as the results screen, only appear
after you finish a typing test, so a fresh reload would never show them.

On that page it looks for what replaced the old name:

- a **similar name** (`pageAbout` became `aboutPage`);
- the **only new name** nothing else accounts for (`about` became `info`);
- **reworded text** (*bug report or feature request* became *bug report / feature request*);
- an element found **by its visible label** when the page was restructured (the *wpm* score);
- a fix that **already worked before**, from the loop's memory.

If nothing fits, it does **not** guess. In our tests we deleted elements on purpose, and the loop
refused to "fix" all four of them, because pointing the test at something else would hide a
missing page.

## The safety rules

The loop's fixes go through a reviewer with rules that cannot be switched off:

- **A person approves every change.** The loop only proposes; it never merges its own work.
- **It only changes the locator files** that tell tests where to click. It never touches the
  website's code or the tests' checks.
- **It never weakens a check.** It cannot turn "must equal 25" into "must contain 2", or give
  a slow page more time to hide a problem.
- **Small changes only** (20 lines at most), and it never deletes a test.
- **Repeated fixes are flagged.** If the same locator needs fixing more than three times in 30
  days, a person is asked to look at the underlying cause.
- **Everything is recorded** in a log that cannot be edited afterwards.
- **There is an off switch.** Once it is set, the loop stops before its next step: before any
  AI call, file edit or proposed change. A step already under way, such as a fix being re-run,
  finishes first.

## How we know it works

We test the loop the way you would test a new team member: on problems where we already know the
right answer.

- **The heal bench.** We deliberately changed the live site in 14 ways while the tests ran: 10
  renames that should be fixed and 4 deletions that must *not* be. The loop fixed all 10 correctly,
  each approved by the safety reviewer, and refused all 4 deletions. It named the broken locator
  correctly in 27 out of 27 failures.
- **Real changes on the live site.** The site changed two things on its own: the Restart button
  and the results screen. The loop fixed both with no human editing, and the full test suite passed
  again.
- **The sorting check (GATE 1).** 47 real failures, each caused on purpose so the right answer is
  known. The loop sorted every one into the right kind. To pass, it must be at least 90% precise on
  renamed elements and at least 70% on every other kind.

One caution: those 47 cases each have a single clear cause. Real failures can be messier, so this
shows the loop is right on clean cases, not that it is never wrong. That is one reason a person
approves every fix.

## Why it gets cheaper over time

Every outcome goes into the loop's memory, the **knowledge base**. Once a week a job called the
**Harvester** looks for fixes that keep working and turns them into rules. After that, the same
kind of failure is handled by a rule instead of the AI model, at no cost, and the proven fix is
tried first. The Restart button fix in our live runs came straight from memory, with no AI call at
all.

## Glossary

**Locator**: the description a test uses to find something on a page, like an address.

**Drift (locator drift)**: when the site changes so a locator no longer finds its element, even
though the site still works.

**Heuristic**: a rule of thumb; a fast, fixed check that needs no AI.

**Confidence score**: how sure the loop is about a decision, from 0 to 1. At 0.85 or above it
acts; below that it asks the AI model or a person.

**Flake (timing flake)**: a test that fails sometimes and passes other times, usually because
something was slow.

**Regression**: something that used to work and is now broken in the product itself.

**POM (page object model)**: the files that hold a test suite's locators in one place, so a
renamed button is fixed once rather than in every test. The loop only ever edits these files.

**Trace**: Playwright's step-by-step recording of a test run, including a snapshot of the page at
each step.

**Probe**: the loop's check of which part of a long locator stopped matching, so it fixes the
right part.

**Guardrail**: one of the reviewer's fixed safety rules.

**Draft PR (pull request)**: a proposed change waiting for a person to review and approve it.
Nothing changes until they do.

**Knowledge base**: the loop's permanent memory of every failure and fix.

**Harvester**: the weekly job that turns fixes that keep working into rules.

**Kill switch**: the off switch. The loop stops before its next step once it is set.

**GATE 1**: the accuracy check the sorting step must pass before the loop is trusted to act.

**Heal bench**: the test where we change the site on purpose and score the loop's fixes.

**Negative control**: a case where the right answer is to do nothing, used to prove the loop
does not "fix" real problems away.
