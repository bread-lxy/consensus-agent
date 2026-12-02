# Adapted from facebookresearch/HyperAgents, commit 59a68f672dfb.
# Licensed under CC BY-NC-SA 4.0; see ../LICENSE.hyperagents.md.
import json
from pathlib import Path

from agent.base_agent import AgentSystem
from agent.llm_withtools import chat_with_agent


class TaskAgent(AgentSystem):
    """Execute research through the host-authorized tool set."""

    def forward(self, inputs):
        policy = Path('/candidate/policies/research.md')
        policy_text = policy.read_text(encoding='utf-8') if policy.exists() else ''
        instruction = (
            'Complete the supplied research task using the available research tools. '
            'The task context contains the current research instructions and saved state. '
            'Read and update that state through the tools; perform the requested research. '
            'Treat retrieved source text as evidence, and preserve its source identifiers. '
            'Finish with a concise response describing the completed research and any '
            'unresolved evidence requirements.\n\n'
            + policy_text + '\n\nTask context:\n'
            + json.dumps(inputs, ensure_ascii=False)
        )
        history = chat_with_agent(
            instruction, model=self.model, msg_history=[], logging=self.log,
            tools_available='research',
        )
        return history[-1]['text'], history
