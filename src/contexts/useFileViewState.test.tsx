import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { NavigationProvider, useNavigation } from './NavigationContext';
import { useFileViewState } from './useFileViewState';
import { getFileIdentity } from './fileIdentity';

const wrapper = ({ children }: { children: React.ReactNode }) => <NavigationProvider>{children}</NavigationProvider>;

it('reset synchronously rejects captured setters/navigation and restores defaults', () => {
  const owner = {};
  const { result } = renderHook(() => ({
    controls: useFileViewState(owner, 'events', 'text', ''),
    navigation: useNavigation(),
  }), { wrapper });
  act(() => result.current.controls[1]('synthetic diagnostic output'));
  const oldSet = result.current.controls[1];
  const oldNavigate = result.current.navigation.navigateTo;
  act(() => {
    result.current.navigation.resetNavigation();
    oldSet('obsolete output');
    oldNavigate({ tab: 'events', fileType: 'netlog' });
  });
  expect(result.current.controls[0]).toBe('');
  expect(result.current.navigation.viewStates.size).toBe(0);
  expect(result.current.navigation.intent).toBeNull();
});

it('release rejects old source writes; a new page never restores the previous controls', () => {
  const owner = {};
  const view = renderHook(() => ({
    controls: useFileViewState(owner, 'events', 'text', ''),
    navigation: useNavigation(),
  }), { wrapper });
  act(() => view.result.current.navigation.setFiles({ netlog: getFileIdentity(owner) }));
  act(() => view.result.current.controls[1]('synthetic query'));
  const oldSet = view.result.current.controls[1];
  act(() => {
    view.result.current.navigation.setFiles({});
    oldSet('released');
  });
  expect(view.result.current.navigation.viewStates.size).toBe(0);
  view.unmount();
  const { result: refreshedResult } = renderHook(() => useFileViewState(owner, 'events', 'text', ''), { wrapper });
  expect(refreshedResult.current[0]).toBe('');
  act(() => oldSet('after unmount'));
  expect(view.result.current.navigation.viewStates.size).toBe(0);
});
