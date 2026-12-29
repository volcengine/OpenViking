import type { InfiniteQueryObserver, InfiniteData } from '@tanstack/query-core';
import type { directoryOptions, DirectoryPage } from './directory-query.js';

export type DirectoryQueryPages = InfiniteData<DirectoryPage>;
export type DirectoryQueryObserver = InfiniteQueryObserver<
  DirectoryPage,
  Error,
  DirectoryQueryPages,
  ReturnType<typeof directoryOptions>['queryKey'],
  number
>;
