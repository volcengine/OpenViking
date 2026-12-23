import pytest

from openviking.core.skill_loader import SkillLoader


@pytest.mark.parametrize(
    "frontmatter",
    [
        "name: wiki\ndescription: Fixture\ncompile:\n  map: [write.md]\n  cite_markers: true\n",
        "name: wiki\ndescription: Fixture\n",
    ],
)
def test_installing_a_skill_keeps_its_frontmatter_fields(frontmatter):
    skill = SkillLoader.parse(f"---\n{frontmatter}---\nWrite pages.")
    reinstalled = SkillLoader.parse(SkillLoader.to_skill_md(skill))

    assert reinstalled["name"] == "wiki" and reinstalled["content"] == "Write pages."
    assert reinstalled.get("compile") == skill.get("compile")
