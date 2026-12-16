import { createElement, type ReactNode } from 'react';
import type {
  ExperienceViewProps,
  ExperienceDashboardSection,
  ExperienceDashboardSectionContext,
  ExperienceDashboardSections,
} from './types.js';

type OpenUri = (uri: string) => void;

export function createSectionRenderer(
  sections: ExperienceDashboardSections | undefined,
  context: Omit<ExperienceDashboardSectionContext, 'section'>,
  states: NonNullable<ExperienceViewProps['states']>,
  events: Partial<
    Record<'experience' | 'trajectory' | 'source' | 'test', OpenUri>
  >,
) {
  const navigation: Partial<Record<ExperienceDashboardSection, OpenUri>> = {
    list: events.experience,
    trajectories: events.trajectory,
    sources: events.source,
    tests: events.test,
  };
  return (section: ExperienceDashboardSection, content: ReactNode) => {
    const render = sections?.[section];
    return render
      ? createElement(render, {
          context: {
            ...context,
            section,
            days:
              section === 'effect' ||
              section === 'outcomes' ||
              section === 'trajectories'
                ? context.days
                : undefined,
            onPageChange:
              section === 'list' || section === 'tests'
                ? context.onPageChange
                : undefined,
            onLoadMore:
              section === 'trajectories' ? context.onLoadMore : undefined,
            state: states[section],
            onOpenUri: navigation[section] ?? context.onOpenUri,
          },
          children: content,
        })
      : content;
  };
}
