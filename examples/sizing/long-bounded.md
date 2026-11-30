# Rewrite the `tidy` error-message reference

The `tidy` command-line tool prints a fixed set of error messages. Users report that the current
error-message reference page is out of date and hard to scan. This document describes one
documentation change: replace that page with a new reference that lists every message below,
what it means, and what the user should do. Nothing else changes.

## Scope

One Markdown page, returned inline. Documentation only: no code, no other pages, no research.
The messages and explanations below are the only source of truth.

## Deliverables

The complete error-message reference page as Markdown text.

## Acceptance criteria

- The page has one section per message listed under "Messages", in the order given, each headed by the exact message text.
- Each section states what the message means and what the user should do, consistent with the facts given for that message.
- The page adds no message, cause, or remedy that this document does not state.

## Style

Write for someone who just saw the message and wants to fix the problem. Lead each section with
the action to take. Keep each section short: one or two sentences of meaning, then the remedy as a
short imperative. Use the exact message text as the heading, in code format. Do not speculate about
causes the facts below do not give. Where the facts give a command, show it in a code block.

## Messages

### `tidy: directory not found`

Meaning: The directory given to scan or move does not exist. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Check the path; tidy does not create directories. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: permission denied`

Meaning: tidy could not read or move a file because of file permissions. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Fix the permissions on the file or folder, or run tidy on a folder you own. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: archive is inside the scanned folder`

Meaning: The --to folder is inside the folder being tidied, which would move files into themselves. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Choose an archive folder outside the folder you are tidying. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: name clash, left in place`

Meaning: A file with the same name already exists in the archive. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: The source file was not moved and nothing was overwritten; rename one of the files and run move again. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: nothing to undo`

Meaning: There is no earlier move to reverse. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: No action is needed; undo keeps only the most recent move. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: undo target changed`

Meaning: A file moved by the last move was changed or removed since, so undo cannot restore it exactly. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Restore that file by hand from the archive folder. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: --days must be a positive number`

Meaning: The value given to --days was zero, negative, or not a number. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Pass a whole number of days greater than zero, such as --days 45. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: unknown command`

Meaning: The first word after tidy was not scan, move or undo. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Run tidy scan, tidy move or tidy undo. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: --to is required for move`

Meaning: move was run without an archive folder. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Add --to followed by the archive folder. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: disk full`

Meaning: The archive drive ran out of space during a move. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Free space on the archive drive, then run tidy undo to roll back the partial move or run move again. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: hidden files skipped`

Meaning: Hidden files were found and left alone, which tidy always does. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: No action is needed; tidy never moves hidden files. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

### `tidy: dry run, nothing moved`

Meaning: move ran with --dry-run, so it only printed what it would do. When this happens, tidy stops processing the current file and continues with the next one unless the message says otherwise. The message is printed once per affected file, so a long run can show it several times.

Remedy: Run the same command without --dry-run to move the files. After fixing the cause, it is safe to run the same tidy command again: files already moved are skipped because they are no longer older than the threshold in the source folder.

## Background for the writer

The current page was written for an early version of tidy and still mentions a configuration
file that no longer exists; do not mention configuration files at all. The support team asked
for the remedy to come first in each section, because most readers arrive from a search for the
exact message. Keep the tone plain and direct. There is no need for an introduction beyond one
sentence saying what the page is for. Do not add a table of contents; the headings are enough.
The page will be published as-is, so it must be complete and self-contained.
