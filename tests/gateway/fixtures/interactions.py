# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Interactions wire shapes copied from Google's documented examples.

Pages are under https://ai.google.dev/gemini-api/docs/, read on 2026-12-22. Nothing here was
recorded from Google's API; a comment marks what no page shows as a whole.
"""

# streaming page, "Streaming interactions", REST.
TEXT_STREAM = rb"""event: interaction.created
data: {"interaction":{"id":"v1_...","status":"in_progress","object":"interaction","model":"gemini-helium"},"event_type":"interaction.created"}

event: interaction.status_update
data: {"interaction_id":"v1_...","status":"in_progress","event_type":"interaction.status_update"}

event: step.start
data: {"index":0,"step":{"type":"thought"},"event_type":"step.start"}

event: step.delta
data: {"index":0,"delta":{"signature":"...","type":"thought_signature"},"event_type":"step.delta"}

event: step.stop
data: {"index":0,"event_type":"step.stop"}

event: step.start
data: {"index":1,"step":{"type":"model_output"},"event_type":"step.start"}

event: step.delta
data: {"index":1,"delta":{"text":"1, 2, 3, 4, 5, 6, ","type":"text"},"event_type":"step.delta"}

event: step.delta
data: {"index":1,"delta":{"text":"7, 8, 9, 10, 11, 12, 13,","type":"text"},"event_type":"step.delta"}

event: step.stop
data: {"index":1,"event_type":"step.stop"}

event: interaction.completed
data: {"interaction":{"id":"v1_...","status":"completed","usage":{"total_tokens":346,"total_input_tokens":11,"input_tokens_by_modality":[{"modality":"text","tokens":11}],"total_cached_tokens":0,"total_output_tokens":90,"total_tool_use_tokens":0,"total_thought_tokens":245},"created":"2026-05-12T18:44:51Z","updated":"2026-05-12T18:44:51Z","service_tier":"standard","object":"interaction","model":"gemini-helium"},"event_type":"interaction.completed"}

event: done
data: [DONE]

"""

# migration guide, "Streaming tools and function calls": the model asks for a tool.
CALL_STREAM = rb"""event: interaction.created
data: {"interaction": {"id": "int_1", "status": "in_progress"}, "event_type": "interaction.created"}

event: interaction.status_update
data: {"interaction_id": "int_1", "status": "in_progress", "event_type": "interaction.status_update"}

event: step.start
data: {"index": 0, "step": {"type": "thought"}, "event_type": "step.start"}

event: step.delta
data: {"index": 0, "delta": {"type": "thought_summary", "content": {"type": "text", "text": "The user wants weather data for Boston. I'll call the get_weather tool."}}, "event_type": "step.delta"}

event: step.stop
data: {"index": 0, "event_type": "step.stop"}

event: step.start
data: {"index": 1, "step": {"type": "function_call", "id": "fc_1", "name": "get_weather", "arguments": {}}, "event_type": "step.start"}

event: step.delta
data: {"index": 1, "delta": {"type": "arguments_delta", "arguments": "{\"location\": \"Boston, MA\"}"}, "event_type": "step.delta"}

event: step.stop
data: {"index": 1, "event_type": "step.stop"}

event: interaction.completed
data: {"interaction": {"id": "int_1", "status": "requires_action", "usage": {"total_input_tokens": 34, "total_output_tokens": 15, "total_tokens": 49}}, "event_type": "interaction.completed"}

event: done
data: [DONE]

"""

# function-calling page, "Stream function call arguments": only the events of one step.
SPLIT_ARGUMENTS = rb"""event: step.start
data: {"index":1,"step":{"id":"WjGHtKV3","signature":"...","type":"function_call","name":"write_file","arguments":{}},"event_type":"step.start"}

event: step.delta
data: {"index":1,"delta":{"arguments":"{\"content\":\"Soft rain taps the pane,\\nCool","type":"arguments_delta"},"event_type":"step.delta"}

event: step.delta
data: {"index":1,"delta":{"arguments":" drops wake the quiet earth.\\n","type":"arguments_delta"},"event_type":"step.delta"}

event: step.delta
data: {"index":1,"delta":{"arguments":"\"","type":"arguments_delta"},"event_type":"step.delta"}

event: step.delta
data: {"index":1,"delta":{"arguments":",\"path\":\"rain.txt","type":"arguments_delta"},"event_type":"step.delta"}

event: step.delta
data: {"index":1,"delta":{"arguments":"\"","type":"arguments_delta"},"event_type":"step.delta"}

event: step.delta
data: {"index":1,"delta":{"arguments":"}","type":"arguments_delta"},"event_type":"step.delta"}

event: step.stop
data: {"index":1,"event_type":"step.stop"}

"""

# streaming page, "Streaming with multiple tools".
MULTI_TOOL_STREAM = rb"""event: interaction.created
data: {"interaction":{"id":"v1_...","status":"in_progress","object":"interaction","model":"gemini-helium"},"event_type":"interaction.created"}

event: interaction.status_update
data: {"interaction_id":"v1_...","status":"in_progress","event_type":"interaction.status_update"}

event: step.start
data: {"index":0,"step":{"id":"mkutnkgn","signature":"","type":"google_search_call"},"event_type":"step.start"}

event: step.delta
data: {"index":0,"delta":{"signature":"...","type":"google_search_call","arguments":{"queries":["largest mountain in Europe"]}},"event_type":"step.delta"}

event: step.stop
data: {"index":0,"event_type":"step.stop"}

event: step.start
data: {"index":1,"step":{"call_id":"mkutnkgn","signature":"","type":"google_search_result"},"event_type":"step.start"}

event: step.delta
data: {"index":1,"delta":{"signature":"...","type":"google_search_result","is_error":false},"event_type":"step.delta"}

event: step.stop
data: {"index":1,"event_type":"step.stop"}

event: step.start
data: {"index":2,"step":{"type":"thought"},"event_type":"step.start"}

event: step.delta
data: {"index":2,"delta":{"signature":"...","type":"thought_signature"},"event_type":"step.delta"}

event: step.stop
data: {"index":2,"event_type":"step.stop"}

event: step.start
data: {"index":3,"step":{"id":"ktr5aysg","type":"function_call","name":"get_weather","arguments":{}},"event_type":"step.start"}

event: step.delta
data: {"index":3,"delta":{"arguments":"{\"location\":\"Mount Elbrus, Russia\"}","type":"arguments_delta"},"event_type":"step.delta"}

event: step.stop
data: {"index":3,"event_type":"step.stop"}

event: interaction.completed
data: {"interaction":{"id":"v1_...","status":"requires_action","usage":{"total_tokens":299,"total_input_tokens":138,"input_tokens_by_modality":[{"modality":"text","tokens":138}],"total_cached_tokens":0,"total_output_tokens":20,"total_tool_use_tokens":0,"total_thought_tokens":141},"created":"2026-05-12T17:24:26Z","updated":"2026-05-12T17:24:26Z","service_tier":"standard","object":"interaction","model":"gemini-helium"},"event_type":"interaction.completed"}

event: done
data: [DONE]

"""

# thinking page, streaming example: step.start already holds content.
THINKING_STREAM = rb"""event: interaction.created
data: {"interaction":{"id":"v1_xxx","status":"in_progress","object":"interaction","model":"gemini-helium"},"event_type":"interaction.created"}

event: step.start
data: {"index":0,"step":{"signature":"","summary":[{"text":"**Evaluating the clues**\n\nI'm considering...","type":"text"}],"type":"thought"},"event_type":"step.start"}

event: step.delta
data: {"index":0,"delta":{"signature":"EpoGCpcGAXLI2nx/...","type":"thought_signature"},"event_type":"step.delta"}

event: step.stop
data: {"index":0,"event_type":"step.stop"}

event: step.start
data: {"index":1,"step":{"content":[{"text":"Based on the clues provided, here","type":"text"}],"type":"model_output"},"event_type":"step.start"}

event: step.delta
data: {"index":1,"delta":{"text":" is the answer to your question...","type":"text"},"event_type":"step.delta"}

event: step.stop
data: {"index":1,"event_type":"step.stop"}

event: interaction.completed
data: {"interaction":{"id":"v1_xxx","status":"completed","usage":{"total_tokens":530,"total_input_tokens":62,"total_output_tokens":171,"total_thought_tokens":297}},"event_type":"interaction.completed"}

event: done
data: [DONE]

"""

# streaming page, "error".
ERROR_EVENT = rb"""event: error
data: {"error":{"message":"Deadline expired before operation could complete.","code":"gateway_timeout"},"event_type":"error"}

"""

# migrate-to-interactions, "Basic input/output", REST.
TEXT_REPLY = {
    "id": "int_123",
    "status": "completed",
    "steps": [
        {
            "type": "user_input",
            "status": "done",
            "content": [{"type": "text", "text": "Tell me a joke."}],
        },
        {
            "type": "model_output",
            "status": "done",
            "content": [{"type": "text", "text": "Why did the chicken cross the road?"}],
        },
    ],
}

# migrate-to-interactions, "Function calling", REST: the call, its result, the answer.
CALL_REPLY = {
    "id": "int_001",
    "status": "requires_action",
    "steps": [
        {
            "type": "user_input",
            "status": "done",
            "content": [{"type": "text", "text": "What's the weather in Boston?"}],
        },
        {
            "type": "function_call",
            "status": "waiting",
            "id": "fc_1",
            "name": "get_weather",
            "arguments": {"location": "Boston, MA"},
        },
    ],
}
RESULT_REQUEST = {
    "model": "gemini-helium",
    "previous_interaction_id": "int_001",
    "input": {
        "type": "function_result",
        "call_id": "fc_1",
        "name": "get_weather",
        "result": [{"type": "text", "text": "52°F with rain"}],
    },
}
RESULT_REPLY = {
    "id": "int_002",
    "status": "completed",
    "steps": [
        {
            "type": "function_result",
            "call_id": "fc_1",
            "name": "get_weather",
            "result": [{"type": "text", "text": "52°F with rain"}],
        },
        {
            "type": "model_output",
            "status": "done",
            "content": [{"type": "text", "text": "It's 52°F with rain in Boston."}],
        },
    ],
}

# function-calling, "Stateless function calling", REST. The page builds the second request
# with jq, so the model's steps between the user's and the result are filled in here.
LIGHT_TOOL = {
    "type": "function",
    "name": "set_light_values",
    "description": "Sets the brightness and color temperature of a light.",
    "parameters": {
        "type": "object",
        "properties": {
            "brightness": {"type": "integer", "description": "Light level from 0 to 100"},
            "color_temp": {"type": "string", "enum": ["daylight", "cool", "warm"]},
        },
        "required": ["brightness", "color_temp"],
    },
}
STATELESS_REQUEST = {
    "model": "gemini-helium",
    "store": False,
    "input": [{"type": "user_input", "content": "Turn the lights down to a romantic level"}],
    "tools": [LIGHT_TOOL],
}
STATELESS_STEPS = [
    {"type": "thought", "signature": "..."},
    {
        "type": "function_call",
        "id": "fc_1",
        "name": "set_light_values",
        "arguments": {"brightness": 25, "color_temp": "warm"},
    },
]
STATELESS_RESULT_REQUEST = {
    **STATELESS_REQUEST,
    "input": [
        *STATELESS_REQUEST["input"],
        *STATELESS_STEPS,
        {
            "type": "function_result",
            "name": "set_light_values",
            "call_id": "fc_1",
            "result": [{"type": "text", "text": '{"brightness": 25, "colorTemperature": "warm"}'}],
        },
    ],
}

# long-decode, REST. The page reads these reply fields but prints no reply.
CONTINUATION_REPLY = {
    "id": "int_1",
    "status": "requires_continuation",
    "continuation_token": "token-1",
    "steps": [{"type": "model_output", "content": [{"type": "text", "text": "We prove"}]}],
}
CONTINUATION_REQUEST = {
    "model": "gemini-4-carbon",
    "previous_interaction_id": "int_1",
    "continuation_token": "token-1",
    "generation_config": {"max_output_tokens": 262144, "thinking_level": "high"},
}

# mid-conversation-instructions: a chain's input, and the end of a stateless history.
SYSTEM_INPUT = [
    {
        "type": "system_input",
        "content": [
            {
                "type": "text",
                "text": "The user is in California. Start your reply with a brief CCPA privacy "
                "rights notice.",
            }
        ],
    },
    {
        "type": "user_input",
        "content": [
            {
                "type": "text",
                "text": "How can I request a copy of the personal data stored on my account?",
            }
        ],
    },
]
