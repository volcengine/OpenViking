# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Build the mini MATLAB project used by the MATLAB parser tests.

The sample is written from the SLX and Stateflow file layout itself, not copied
from a MATLAB installation or an example project, so it can live in this
repository: one model, one subsystem, one named signal, one Stateflow chart with
one transition. Run this file to regenerate the committed sample::

    python tests/parse/parsers/matlab_mini/make.py

``mini_controller.slx`` is a zip of XML members; ``init_params.m`` is a plain
script. Both are small enough to read in a diff. The sample project is written to
``project/`` next to this file so the generator itself is not part of the import.
"""

from __future__ import annotations

import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent / "project"

MODEL = "mini_controller"

BLOCKDIAGRAM = """<?xml version="1.0" encoding="utf-8"?>
<ModelInformation Version="1.0">
  <Model>
    <P Name="ModelUUID">2b7e1a90-6f4c-4d33-9a51-1d0f5c1d6c11</P>
    <P Name="ModelName">{model}</P>
    <P Name="Solver">FixedStepDiscrete</P>
    <P Name="FixedStep">0.01</P>
    <System Ref="system_root"/>
  </Model>
</ModelInformation>
"""

ROOT_SYSTEM = """<?xml version="1.0" encoding="utf-8"?>
<System>
  <P Name="Location">[40, 40, 700, 420]</P>
  <Block SID="1" Name="cmd_in" BlockType="Inport">
    <P Name="Port">1</P>
    <P Name="OutDataTypeStr">Inherit: auto</P>
  </Block>
  <Block SID="2" Name="TorqueGain" BlockType="Gain">
    <P Name="Gain">2</P>
    <P Name="OutDataTypeStr">Inherit: Inherit via internal rule</P>
  </Block>
  <Block SID="3" Name="Control" BlockType="SubSystem">
    <P Name="TreatAsAtomicUnit">off</P>
    <PortCounts in="1" out="1"/>
    <System Ref="system_control"/>
  </Block>
  <Block SID="4" Name="torque_out" BlockType="Outport">
    <P Name="Port">1</P>
  </Block>
  <Line>
    <P Name="Src">1#out:1</P>
    <P Name="Dst">3#in:1</P>
    <P Name="Name">torque_cmd</P>
  </Line>
  <Line>
    <P Name="Src">3#out:1</P>
    <P Name="Dst">2#in:1</P>
  </Line>
  <Line>
    <P Name="Src">2#out:1</P>
    <P Name="Dst">4#in:1</P>
  </Line>
</System>
"""

CONTROL_SYSTEM = """<?xml version="1.0" encoding="utf-8"?>
<System>
  <P Name="Location">[120, 120, 420, 260]</P>
  <Block SID="5" Name="Chart1" BlockType="SubSystem">
    <P Name="SFBlockType">Chart</P>
    <PortCounts in="1" out="1"/>
  </Block>
  <Block SID="6" Name="cmd_in" BlockType="Inport">
    <P Name="Port">1</P>
  </Block>
  <Block SID="7" Name="cmd_out" BlockType="Outport">
    <P Name="Port">1</P>
  </Block>
  <Line>
    <P Name="Src">6#out:1</P>
    <P Name="Dst">5#in:1</P>
    <P Name="Name">speed</P>
  </Line>
  <Line>
    <P Name="Src">5#out:1</P>
    <P Name="Dst">7#in:1</P>
    <P Name="Name">cmd</P>
  </Line>
</System>
"""

MACHINE = """<?xml version="1.0" encoding="utf-8"?>
<Stateflow>
  <machine id="1">
    <P Name="sfVersion">82500000</P>
    <Children>
      <target id="2" name="sfun">
        <P Name="description">Default S-Function target.</P>
      </target>
      <chart Ref="chart_1"/>
    </Children>
  </machine>
  <instance id="3">
    <P Name="machine">1</P>
    <P Name="name">Control/Chart1</P>
    <P Name="chart">1</P>
  </instance>
</Stateflow>
"""

CHART = """<?xml version="1.0" encoding="utf-8"?>
<chart id="1">
  <P Name="name">Control/Chart1</P>
  <P Name="decomposition">CLUSTER_CHART</P>
  <P Name="updateMethod">DISCRETE</P>
  <P Name="sampleTime">0.01</P>
  <P Name="chartFileNumber">1</P>
  <P Name="actionLanguage">1</P>
  <Children>
    <state SSID="11">
      <P Name="labelString">Idle
en: cmd = 0;</P>
      <P Name="type">OR_STATE</P>
      <P Name="decomposition">CLUSTER_STATE</P>
    </state>
    <state SSID="12">
      <P Name="labelString">Run
en: cmd = 1;</P>
      <P Name="type">OR_STATE</P>
      <P Name="decomposition">CLUSTER_STATE</P>
    </state>
    <transition SSID="21">
      <P Name="labelString">[speed &gt; 5]</P>
      <src>
        <P Name="SSID">11</P>
      </src>
      <dst>
        <P Name="SSID">12</P>
      </dst>
      <P Name="executionOrder">1</P>
    </transition>
  </Children>
</chart>
"""

CONTENT_TYPES = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="text/xml"/>
</Types>
"""

RELS = """<?xml version="1.0" encoding="utf-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="simulink/blockdiagram.xml"/>
</Relationships>
"""

SCRIPT = """% Mini controller parameters. Self-made sample for the MATLAB parser tests.
gain = 2;
threshold = 5;
"""


def build(path: str | Path) -> Path:
    """Write the SLX model to *path* and return it."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    members = {
        "[Content_Types].xml": CONTENT_TYPES,
        "_rels/.rels": RELS,
        "simulink/blockdiagram.xml": BLOCKDIAGRAM.format(model=MODEL),
        "simulink/systems/system_root.xml": ROOT_SYSTEM,
        "simulink/systems/system_control.xml": CONTROL_SYSTEM,
        "simulink/stateflow/machine.xml": MACHINE,
        "simulink/stateflow/chart_1.xml": CHART,
    }
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in members.items():
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, text)
    return path


def build_project(directory: str | Path) -> Path:
    """Write the sample project (model plus script) into *directory*."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    build(directory / f"{MODEL}.slx")
    (directory / "init_params.m").write_text(SCRIPT, encoding="utf-8")
    return directory


if __name__ == "__main__":
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE
    build_project(target)
    print(f"wrote {target / (MODEL + '.slx')}")
