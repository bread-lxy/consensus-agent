# Copyright (c) Meta Platforms, Inc. and affiliates.
# Adapted from facebookresearch/HyperAgents, commit 59a68f672dfb.
# Licensed under CC BY-NC-SA 4.0; see ../LICENSE.hyperagents.md.
from agent.base_agent import AgentSystem
from agent.llm_withtools import chat_with_agent


class MetaAgent(AgentSystem):
    """Improve inherited task and meta programs using recorded execution evidence."""

    def forward(self, repo_path, eval_path, iterations_left=None):
        instruction = f'''Improve the agent implementation in {repo_path}.
Read {eval_path}/context.json and the inherited task_agent.py and meta_agent.py.
Use the supplied execution evidence to identify a concrete, reusable failure cause.
A task-agent change should improve research execution. A meta-agent change should
improve diagnosis or the generation and verification of subsequent modifications.
Both programs may be changed; a meta change must remain able to modify both programs.
The next generation will execute the inherited Python classes, not an appended prompt.

Editable files are task_agent.py, meta_agent.py, and text files below skills/, tools/,
and policies/. Preserve class names, constructors, and forward method signatures.
The official agent package and the worker adapter are read-only infrastructure.
Research tasks use tools_available='research'; meta work uses the official bash/editor.
Do not change benchmark labels, evaluator definitions, host permissions, or budget limits.
Use Python's ast.parse for syntax checks without writing bytecode or temporary artifacts.
Record the concrete reason and expected effect in your final response. Preserve any
useful prior task and meta changes. Remaining generations: {iterations_left}.
'''
        return chat_with_agent(
            instruction, model=self.model, msg_history=[], logging=self.log,
            tools_available='all',
        )
