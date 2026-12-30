// UserPromptSubmit hook: hands late answers to the sender's next turn.
const answers = await (await fetch(process.env.HUB + "/undelivered")).json();
if (answers.length)
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: "agentpost: late answers arrived:\n" + JSON.stringify(answers),
    },
  }));
