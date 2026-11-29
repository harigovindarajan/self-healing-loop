---
title: self-healing-loop
---

# self-healing-loop

A loop that watches a Playwright test suite fail, works out why, and proposes a fix for the safe
kind of failure: a renamed or moved element on the page. A person approves every fix.

- **[How it works](how-it-works.html)**: the whole workflow in plain English, with a glossary.
  Start here if you don't work on the code.
- **[Interactive walkthrough](heal-loop-walkthrough.html)**: step real failures through every
  stage of the loop and see what each stage decided.
- **[Architecture diagram](architecture.html)**: the packages and how a failure flows between them.
- **[Source and technical README](https://github.com/harigovindarajan/self-healing-loop#readme)**
