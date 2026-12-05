---
name: "concurrency-review-logger"
description: >-
  Append a completed Java concurrency code-review problem to the user's
  interactive HTML revision file. Use this skill AFTER a concurrency
  bug-finding practice problem has been fully discussed — meaning the user
  has attempted to find bugs, Claude has revealed all bugs, the corrected
  code has been shown, and the debrief is done. Trigger on phrases like
  "add this to the file", "save this problem", "log this", "append to the
  HTML", "update the revision doc", or when Claude is about to move on to
  the next problem and the current one hasn't been saved yet. Also trigger
  automatically at the end of every concurrency code-review problem discussion
  if the HTML file exists, even if the user doesn't explicitly ask — just
  confirm before appending. Do NOT trigger mid-discussion before all bugs
  have been revealed and the fix shown.
---

# Concurrency Review Logger

Append a fully-discussed Java concurrency code-review problem to the user's
revision HTML file at `/mnt/user-data/outputs/java-concurrency-code-review-prep.html`.

## When to use

After a concurrency bug-finding problem is **fully resolved** — the user has
attempted to find bugs, all bugs have been revealed, corrected code has been
shown with explanations, and both sides are ready to move on. If the file
doesn't exist yet, create it from the template in `references/base-template.html`.

## Workflow

1. **Read the current HTML file** at `/mnt/user-data/outputs/java-concurrency-code-review-prep.html`.
   If it doesn't exist, read `references/base-template.html` (bundled with this skill)
   and copy it to the output path first.

2. **Determine the next problem number** by finding the last `id="pN"` in the HTML.
   The new problem is N+1.

3. **Gather the problem data from the conversation.** Extract:
   - Problem title (short, descriptive)
   - Scenario description (1–2 sentences)
   - Buggy code (the original code given to the user)
   - Bug list with: title, severity tag, description, fix summary
   - Fixed code in diff format (removed lines in red, added lines in green)
   - Any alternative approaches discussed
   - Key concept tags

4. **Build the HTML block** following the exact structure in `references/problem-template.md`.
   Every problem card MUST have:
   - A `<details class="problem" id="pN">` wrapper
   - A summary header with problem number, title, bug count
   - Four tabs: Buggy Code, Bugs (N), Fixed Code (Diff), Alternative Fix
   - Syntax highlighting using the CSS classes already in the file
   - Diff-style lines using `line-removed` and `line-added` classes
   - Bug severity tags using the existing tag classes
   - Concept tags at the bottom of the Bugs tab

5. **Insert the new block** into the HTML file just before the
   `<!-- INSERT_NEW_PROBLEM_HERE -->` comment marker. Use `str_replace` to
   replace the marker with: `{NEW_PROBLEM_HTML}\n\n<!-- INSERT_NEW_PROBLEM_HERE -->`.
   This keeps the marker in place for the next problem. If the marker is
   missing, insert before the `<script>` tag at the bottom.

6. **Present the updated file** to the user using `present_files`.

## Severity tag mapping

Use these CSS classes for bug severity:

| Severity | CSS class | When to use |
|----------|-----------|-------------|
| CRITICAL | `tag-critical` | Deadlocks, permanent lock holds, data corruption |
| DATA RACE | `tag-major` | Unsynchronized access to shared mutable state |
| UNSAFE PUB | `tag-major` | Unsafe publication, this-escape |
| LIVENESS | `tag-major` | Missed signals, interrupt swallowed, starvation |
| VISIBILITY | `tag-subtle` | Missing volatile, stale reads, torn reads |
| PERFORMANCE | `tag-perf` | Unnecessary contention, over-synchronization |
| LOGIC | `tag-logic` | Functional bugs (wrong result, not concurrency-specific) |

## Syntax highlighting CSS classes

The HTML file has these classes for code coloring. Use them when building
code blocks:

- `.kw` — keywords (`public`, `class`, `if`, `return`, `new`, `try`, etc.)
- `.tp` — types (`String`, `Map`, `Thread`, `ReentrantLock`, etc.)
- `.fn` — function/method names (`get`, `put`, `lock`, `start`, etc.)
- `.cm` — comments
- `.nu` — numeric literals
- `.st` — string literals
- `.an` — annotations

## Diff line classes

```html
<!-- Line that was REMOVED (buggy) — red left border -->
<span class="line-removed"><span class="cm">-  code here</span></span>

<!-- Line that was ADDED (fix) — green left border -->
<span class="line-added">   code here</span>

<!-- Fix comment on an added line -->
<span class="line-added"><span class="cm">+  // FIX N: explanation</span></span>
```

## Important rules

- Always read the existing HTML file first to get the current problem count.
- Use `str_replace` to insert the new block at the placeholder comment.
  If the placeholder is gone, insert before `</script>` or `</body>`.
- Preserve all existing content — never overwrite the file.
- The tab JavaScript function `switchTab` is already in the file; don't duplicate it.
- Each problem's tab IDs must be unique: use `pN-buggy`, `pN-bugs`, `pN-fixed`, `pN-alt`
  where N is the problem number.
- If there was no alternative approach discussed, still include the tab but
  put a brief note like "No alternative approach was discussed for this problem."
- HTML-escape any `<`, `>`, `&` in the Java code that isn't part of an HTML tag.
- After inserting, present the file so the user can see the update.

## Reference

See `references/problem-template.md` for the exact HTML structure to follow
for each new problem card.
