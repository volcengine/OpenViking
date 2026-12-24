import pytest

from openviking.core.skill_loader import SkillLoader


@pytest.mark.parametrize("extra", ["compile:\n  map: [write.md]\n  cite_markers: true\n", ""])
def test_skill_loader_preserves_compile_frontmatter(extra):
    skill = SkillLoader.parse(f"---\nname: wiki\ndescription: Fixture\n{extra}---\nWrite pages.")
    reinstalled = SkillLoader.parse(SkillLoader.to_skill_md(skill))
    assert reinstalled["name"] == "wiki" and reinstalled.get("compile") == skill.get("compile")
