# Problems

The **Problems** page of the [dashboard](dashboard.md) groups failed runs by the error
they share, so that one cause shows up once. It lists what the logs say. It does not
decide that a change is to blame.

| Address | Page |
| --- | --- |
| `/problems` | The problems of the last 30 days, with the first one open beside the list on a wide screen. |
| `/problems?show=all` | Every problem that Hugi has runs of. |
| `/problems/<id>` | One problem, with the list beside it on a wide screen. It takes `show=all` too. |

## Which runs count

Hugi reads the newest 1,000 failed runs that it [keeps](records.md#retention), whatever
their age. It reads each one as [the page of a failed run](failures.md#what-hugi-reads-from-the-log)
does: the log of the step that explains the run, and up to 100 failures in it.

A failed run belongs to no problem if no step explains it, if its log cannot be read, or if
no format finds a failure. The list counts these runs apart.

## What makes one problem

Hugi compares failures by the rules for
[the same failure](failures.md#the-same-failure-in-other-runs), and gives each one an error.

1. Two failures have one error if their whole messages are the same, but for the times in them.
2. Two Rust failures also have one error if the operating system gave them the same message.
3. A [general error](failures.md#failures-that-are-explained), such as a timeout, says little about the cause. Two failures with one must also be of the same test or tool. So must two failures that have no error.
4. Failed tests of two repositories never have one error. Failed tools can, because a tool that does not install often has its cause in the Mac or the image.

Errors that occur in exactly the same runs are one problem. So 17 tests that broke together
are one problem, and not 17.

A run can belong to several problems. The counts of the problems can therefore add up to more
than the failed runs.

### Address of a problem

Each error has an ID, 16 hexadecimal characters that depend only on the error, and on the
repository and the test where the rules above compare them. A problem's address has the
ID of the error that its oldest run names first. The ID of any other of its errors opens
the same problem.

If errors stop occurring together, their problem splits. Each ID then opens the problem
that has its error.

## The list

The most frequent problem comes first. Of two with as many runs, the one that was seen last comes first.

Each row has the number of failed runs, a title, the lanes, and when the problem was last
seen. In the list of the last 30 days, only the runs that started in that time count.
The heading gives the number of failed runs and problems, and says how many runs the
largest problem has if that is more than half.

Problems of which Hugi has a single run stand behind **Show more**, unless there are no others.

A row says `Stopped` in front of the date if the problem [blocked its lanes](#a-problem-that-blocked-its-lanes)
and each of them has passed since.

The title comes from the log.

| Problem | Title |
| --- | --- |
| One test or tool | Its name and the error, as [the page of a run](failures.md#what-hugi-reads-from-the-log) shortens it. |
| One error in several tests or tools | The error and how many tests or tools had it. |
| Several errors | The name of the first test, and how many more there are. |

If no run failed, the page says so.

## The page of a problem

The lede gives the number of runs, the lanes, and when the first and the last run started.

- **Failed runs per day** covers 30 days. They end today or, if the problem was last seen before them, on the day it was last seen. The chart shows the runs of this problem beside every other failed run, of any repository. A day is a day in the Mac's time zone.
- **What they have in common** shows the first error's message as the newest run printed it, up to 40 lines. The facts below it are the step, the median duration of the runs, and the range of the [load at the start](records.md#host-load). Hugi leaves out the load if a run did not record it.
- **What failed in the newest run** names the tests or tools of this problem.
- **Runs** lists the newest 10 runs. A control opens the rest.
- **Your note** is the [note](#notes).

The page of a failed run links to its problems, if Hugi has other runs of them. It names the
three largest at most.

### A problem that blocked its lanes

A problem blocked its lanes if it has at least five runs and no run of those lanes passed between
its first and its last run. The page then says that no run of the lanes passed in that time.

## Notes

Each problem can have one note, for what someone found out about it. It is plain text of up to 2,000
characters. Hugi shows it as text and never acts on it.

**Add a note** or **Edit note** opens the form. It works in a browser that runs no script.
Saving an empty note removes it. If two browsers save, the last one wins. The page shows which
browser saved the note, and when.

A request must come from a [paired browser](pairing.md) and from one of Hugi's own pages, by
the rule for [the controls](controls.md#who-can-use-them). The service log names the browser and
the problem, and not the text.

If Hugi cannot save the note, the page says so and keeps the text in the form.

### Stored notes

Hugi keeps notes in `notes` beside the [runs directory](records.md), one file for each. Only the user can read them.

```text
hugi/
|-- runs/              Run records and logs
`-- notes/<id>.json    One note: its text, when it was saved, and from which browser
```

A note belongs to one error: the one in the problem's address when the note was first saved. If the
problem splits, the note stays with that error. If a problem has the notes of several errors,
the page shows and edits the one that was saved last.

[Retention](records.md#retention) does not delete notes. If a problem comes back after
its runs are gone, it has its note again.

If Hugi cannot read a note's file, it logs a warning, and the page says so. Saving replaces the file.

## Limits

- Hugi reads one log at a time, gives way to the coordinator between logs, and keeps what it found in memory. It shares this with the [evidence about a failure](failures.md#limits). A restart reads the logs again.
- A page waits at most two seconds. After that, it says that Hugi is still reading, and [updates itself](dashboard.md#updates). A failed run's page leaves out the links instead. Saving a note waits until the reading is done.
- Hugi asks GitHub nothing.

[Why a run failed](failures.md) · [Dashboard](dashboard.md) · [Run page](run-page.md)
