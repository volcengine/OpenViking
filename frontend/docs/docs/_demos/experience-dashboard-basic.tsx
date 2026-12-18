import { Button, Space } from '@arco-design/web-react';
import { useLang } from '@rspress/core/runtime';
import { useMemo, useState } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import {
  ExperienceDashboard,
  type ExperienceDataSource,
} from '@openviking/react/modules/experience-dashboard';
import '@openviking/react/modules/experience-dashboard/style.css';
import {
  experienceViewData,
  DEMO_EXPERIENCE,
  DEMO_TRAJECTORY,
} from '#dashboard-demo-data';

export default function ExperienceDashboardBasic() {
  const zh = useLang() === 'zh';
  const [attempt, setAttempt] = useState(0);
  const [armed, setArmed] = useState(false);
  const [path, open] = useState('');
  const source = useMemo(() => {
    let fail = attempt > 0;
    return {
      async effect({ startDate }) {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return startDate
          ? { injectionCount: 6, recallCount: 8, injectionRate: 0.75 }
          : { injectionCount: 14, recallCount: 20, injectionRate: 0.7 };
      },
      async outcomes() {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return experienceViewData.outcomes ?? [];
      },
      async trajectories({ offset, startDate, signal }) {
        await new Promise((resolve) => setTimeout(resolve, 180));
        signal.throwIfAborted();
        if (offset > 0 && fail) {
          fail = false;
          setArmed(false);
          throw new Error(zh ? '模拟追加失败' : 'Simulated append failure');
        }
        const total = startDate ? 3 : 5;
        const items = Array.from(
          { length: Math.min(2, total - offset) },
          (_, i) => ({
            uri: DEMO_TRAJECTORY.replace('.md', '-' + (offset + i + 1) + '.md'),
            name:
              (zh ? '发布验证 ' : 'Release verification ') + (offset + i + 1),
          }),
        );
        return {
          items,
          total,
          hasMore: offset + items.length < total,
          nextOffset: offset + items.length,
        };
      },
      async sources() {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return experienceViewData.sources ?? [];
      },
      async tests() {
        await new Promise((resolve) => setTimeout(resolve, 180));
        return {
          items: [
            {
              id: 'test-1',
              uri: DEMO_TRAJECTORY,
              content: zh
                ? 'User: 检查发布清单\nAssistant: 已核对回滚步骤。'
                : 'User: Check the release plan.\nAssistant: Rollback steps verified.',
            },
          ],
          total: 1,
        };
      },
    } satisfies ExperienceDataSource;
  }, [attempt, zh]);
  return (
    <OpenVikingProvider>
      <Space wrap>
        <Button
          size="small"
          onClick={() => {
            setArmed(true);
            setAttempt((n) => Math.max(1, n + 1));
          }}
        >
          {zh ? '模拟下一页失败' : 'Fail the next page'}
        </Button>
        <Button
          size="small"
          onClick={() => {
            setAttempt((n) => (n > 0 ? 0 : n - 1));
            setArmed(false);
            open('');
          }}
        >
          {zh ? '重置示例' : 'Reset example'}
        </Button>
        {armed && (
          <span role="status">
            {zh ? '下一次追加将模拟失败。' : 'The next append will fail.'}
          </span>
        )}
      </Space>
      <div style={{ height: 490, marginTop: 12 }}>
        <ExperienceDashboard
          kind="file"
          uri={DEMO_EXPERIENCE}
          source={source}
          onOpenUri={open}
        />
      </div>
      {path && <output style={{ overflowWrap: 'anywhere' }}>{path}</output>}
    </OpenVikingProvider>
  );
}
