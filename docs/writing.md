# Write documentation

Help a reader finish one task or answer one question. Use the principles of
ASD-STE100 Simplified Technical English where they help a developer read the
text once and act on it. Hugi uses a practical subset. Exact names and technical
meaning take priority over a word list.

## Choose where the information belongs

- Keep the [project README](../README.md) short. Explain who can use Hugi, what it does, and how to try one lane.
- Give each topic one home. Link it from the [documentation index](README.md) and the step where readers need it.
- In a guide, state the goal and prerequisites. Put each warning before the action it affects. Show the expected result and where to look if it differs.
- In a reference, give exact inputs, defaults, limits, and failure cases. Keep ordered rules in order. Link to explanations and [decisions](decisions/README.md) for the reasons.
- When behavior changes, update the reference and CLI help together. Preserve the meaning and history of accepted decisions.

## Use plain English

Write in the present tense. Name the actor. Use one term for one meaning.
In an introduction, start with GitHub's words, such as *check* and *result*.
Define *lane* and *verdict* on first use. Follow the [glossary](glossary.md)
in technical text. Keep literal flags, file names, and error messages exact.

Give one instruction per sentence. Aim for 20 words or fewer in an instruction
and 25 in a description. Keep the words that make a condition precise.

> If you move Tart or Git, install the service again. Hugi copies the search path during installation.

## Show the reader what to do

Put commands in fenced `sh` or `bash` blocks. Omit the shell prompt. Name the
working directory and any values the reader must replace. Use inline code for
a flag, path, or identifier. Show output in a separate `text` block.

For example, from the Hugi source directory, check the package version.

```sh
bun -p 'require("./package.json").version'
```

Use a fenced `text` block for an ASCII directory tree. Mark partial trees as
examples. Explain each path beside it. Use [the lane declaration](reference/lanes.md)
as a model.

Use Mermaid for a sequence, decision, or relationship that is easier to see
than to describe. Keep labels short. State the main point in prose so the
page works without the diagram. See [How Hugi works](how-it-works.md).

## Check the change

1. Follow the links from the project README. Check relative paths and heading anchors.
2. Check commands against the current CLI. Run safe examples in a disposable project. Check the syntax of commands that change external state.
3. Check configuration examples against the parser. Compare paths with the source tree.
4. Render each Mermaid block. Check labels at a narrow width.
5. Run the [project checks](contributing.md#build-and-test).
