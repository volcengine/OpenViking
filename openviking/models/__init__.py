# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

# Load the OpenAI resource modules under this package's import lock, before
# VLM and embedding workers first access the SDK's lazy client properties.
# Keep the import explicit for SDK versions with lazy resource packages.
try:
    import openai.resources
    import openai.resources.chat
    import openai.resources.embeddings
except ImportError:
    # Preserve optional-provider imports; the selected provider reports errors.
    pass
