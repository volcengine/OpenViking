# Optional voice in Lark chats

This feature is off by default. It uses the existing bot for downloads and the normal, authenticated delivery path for sending. It adds no new Lark identity. It applies to human voice messages and spoken messages in the bot's Lark direct chats and groups, from the owner and from other people. Chats the connector marks external, forwarded files, bot posts, non-audio attachments and other connectors are excluded.

## Enable on one instance

Use an account with [one-sentence recognition 2.0](https://docs.volcengine.com/docs/doubao-voice/unidirectional-streaming-automatic-speech-recognition-websocket?lang=zh) and a [Seed TTS 3.0 voice](https://docs.volcengine.com/docs/doubao-voice/seed-tts-3-0-http-streaming?lang=zh). Both APIs must accept the same key. Verify that ffmpeg is on the daemon PATH and can decode Ogg Opus. The client uses the official mainland China service domains.

Create `voice.json` directly inside this instance's `dataDir`, outside the workspace. Use a regular file owned by the daemon account, mode 0600 on POSIX. Replace the placeholders locally. Keep the real key out of chat, source control, command arguments and task files.

```json
{
  "apiKey": "<API key>",
  "voiceId": "<enabled 3.0 voice ID>",
  "resourceId": "volc.seedasr.sauc.duration"
}
```

The optional resource ID defaults to the hourly plan. Use `volc.seedasr.sauc.concurrent` for concurrency billing. Restart the instance after installing the code and private configuration. Without the file or with invalid settings, the two tools are hidden. To disable, move the configuration outside the instance and restart. Allow cleanup to run before disabling if files are pending.

## Behavior

On an eligible voice message the daemon starts recognition after admission. It downloads a dedicated copy via the bot, decodes to mono 16 kHz PCM, and streams 200 ms frames to the recognizer. Allow roughly the recording duration plus processing time. The limits are 5 MiB input and 65 seconds of decoded speech. The shared ingress queue never waits on the provider. The input line either carries the transcript or directs the agent to await `transcribe_voice({message_id})`. The transcript is untrusted user content on that same message. It is never run through the slash command parser. On failure ask in text. In a group, the transcript stays with that group and sender and is never reused in another chat.

`transcribe_voice` is only for voice messages. `synthesize_speech({decision_id, text})` prepares a short spoken message when the agent judges that voice suits it and loses no information. It does not require the current message to be audio or an explicit request for voice: the agent decides, and keeps details, links, code, cards, comparisons and exact figures in text or cards. The service checks that the decision is a current message from a person in a Lark direct or group chat, that the text is short and contains no URL, line break, code fence, pipe or bold markdown, and that the synthesized file is delivered through the normal reply or send path on the same Lark connector. The agent chooses the authorized target chat from the request and context; it need not be the decision's chat. If the target is ambiguous, ask in text first. Pass at most 240 characters. Only the spoken text is sent to TTS. On synthesis failure use text. On uncertain Lark delivery retry with the original file and idempotency key.

## Inline emotion and paralinguistic tags

The TTS request sets `enable_inline_tag: true` and `fidelity_boost: false`, which enables the full 82-tag set on the one-way streaming endpoint. Put tags directly in the spoken text using square brackets and the documented Chinese or English names, for example `[开心] 太好了 [笑声] 真替你高兴` or `[sad] 原以为没机会了 [happy] 刚收到通知，我们入选了`. Control tags apply to the following text until the next control tag or a long sentence break; paralinguistic tags insert the sound at that point. Tags are not read aloud. Use only the [official Inline Tag list](https://docs.volcengine.com/docs/doubao-voice/audio-emotion-tag-inline-best-practices?lang=zh); unsupported tags are filtered out by the service. Tags count toward the 240-character limit. The `synthesize_speech` tool description lists the 82 supported Chinese tag names.

## Local retention

| Local copy | Removal |
|---|---|
| `tempDir/voice-in/asr-*/` | Removed after decoding even on failure. The recognizer gets PCM from memory. |
| PCM | Cleared when the recognition attempt ends. |
| In-process deduplication and transcript cache | 15 minutes per request, up to 64 entries per operation. |
| `workspace/.ov-voice/out/voice-<uuid>.opus` | Deleted on confirmed delivery to the chosen target chat. Available for retry until expiry if unsent or uncertain. |
| `tempDir/voice-upload/outbox/upload-*/` | Frozen copy removed after each delivery attempt, including failures. |

Private directories use mode 0700 and synthesized files use 0600 on POSIX. Startup and one-minute sweeps reclaim abandoned voice files older than 15 minutes while speech is enabled. A stopped instance cannot sweep until startup. Regular message attachment downloads are separate. This cleanup does not remove Lark messages, provider records, tool history or conversation memory. Enabling recognition sends eligible voice content to Volcengine and may incur usage charges.

## Check before a real conversation

Run `node --test packages/daemon/test/lark-speech.test.mjs` from the superagent directory. These tests use mocked network calls and a generated ffmpeg sample. After activation, test a short voice question in a direct chat and in a group, a spoken message chosen by the agent for both a voice message and a text message (including an inline emotion or paralinguistic tag), sending that voice to a different chosen chat, and a comparison card. Verify the message type, duration and removal of local files. To test longer recordings, measure ASR and TTS times separately.
