"""Message module - based on opencode Part design.

Message = role + parts
"""

from openviking.message.message import Message
from openviking.message.part import (
    ContextPart,
    ImagePart,
    Part,
    TextPart,
    ToolPart,
)

__all__ = [
    "Message",
    "Part",
    "TextPart",
    "ContextPart",
    "ImagePart",
    "ToolPart",
]
