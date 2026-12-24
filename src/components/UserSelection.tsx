import { useEffect, useId, useState } from 'react';
import { Card, CARD_ACTION_PROPS } from './ui/Card';
import { Button } from './ui/Button';
import { SectionHeader } from './ui/SectionHeader';

export interface ConfigOption {
  name: string;
  displayName: string;
}

interface UserFetchState {
  key: string;
  users: ConfigOption[];
  error: string;
}

interface UserSelectionProps {
  network: string;
  upgradeId: string;
  onSelect: (cfg: ConfigOption) => void;
}

export function UserSelection({ network, upgradeId, onSelect }: UserSelectionProps) {
  const profileGroupId = useId();
  const normalizedNetwork = network.toLowerCase();
  const requestKey =
    normalizedNetwork && upgradeId ? JSON.stringify([normalizedNetwork, upgradeId]) : null;
  const [fetchState, setFetchState] = useState<UserFetchState | null>(null);
  const [selection, setSelection] = useState<{
    fetchState: UserFetchState;
    userName: string;
  } | null>(null);

  const currentFetchState =
    requestKey !== null && fetchState?.key === requestKey ? fetchState : null;
  const loadingUsers = requestKey !== null && currentFetchState === null;
  const availableUsers = currentFetchState?.users ?? [];
  const error = currentFetchState?.error ?? '';
  const selectedUser =
    currentFetchState !== null && selection?.fetchState === currentFetchState
      ? (availableUsers.find(option => option.name === selection.userName) ?? null)
      : null;

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();

    const fetchAvailableUsers = async () => {
      try {
        const params = new URLSearchParams({
          network: normalizedNetwork,
          upgradeId,
        });
        const response = await fetch(`/api/upgrade-config?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          const message = await response.text();
          throw new Error(message || response.statusText);
        }
        const { configOptions } = await response.json();

        if (controller.signal.aborted) return;

        setFetchState({
          key: requestKey,
          users: configOptions,
          error: '',
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        console.error('Failed to fetch upgrade config:', err);
        setFetchState({
          key: requestKey,
          users: [],
          error: `Failed to fetch upgrade config: ${message}`,
        });
      }
    };

    fetchAvailableUsers();

    return () => controller.abort();
  }, [normalizedNetwork, upgradeId, requestKey]);

  return (
    <div className="w-full animate-fade-in">
      <SectionHeader
        title="Select Profile"
        description="Identify which profile you are signing as. This determines the derivation path (account index) and configuration used."
      />

      <div className="mb-8">
        <div className="flex flex-col gap-4">
          {loadingUsers ? (
            <div className="flex items-center justify-center p-12 bg-white rounded-2xl border border-[var(--cds-border)] border-dashed">
              <div className="flex flex-col items-center">
                <div className="h-8 w-8 animate-spin rounded-full border-2 border-[var(--cds-primary)] border-t-transparent mb-4" />
                <p className="text-sm font-medium text-[var(--cds-text-secondary)]">
                  Loading profiles...
                </p>
              </div>
            </div>
          ) : availableUsers.length === 0 ? (
            <div className="p-8 bg-white rounded-2xl border border-[var(--cds-border)] text-center">
              <p className="text-sm text-[var(--cds-text-secondary)]">
                No user profiles found for this network and task.
              </p>
            </div>
          ) : (
            <fieldset className="min-w-0 border-0 p-0 m-0">
              <legend className="sr-only">Available signing profiles</legend>
              <div className="flex flex-col gap-4">
                {availableUsers.map((option, index) => {
                  const isSelected = selectedUser?.name === option.name;
                  const optionId = `${profileGroupId}-${index}`;
                  const descriptionId = `${optionId}-desc`;

                  return (
                    <Card
                      key={option.name}
                      interactive
                      selected={isSelected}
                      className="flex items-center justify-between"
                    >
                      <input
                        id={optionId}
                        type="radio"
                        name={profileGroupId}
                        value={option.name}
                        {...CARD_ACTION_PROPS}
                        aria-describedby={descriptionId}
                        checked={isSelected}
                        onChange={() => {
                          if (currentFetchState) {
                            setSelection({ fetchState: currentFetchState, userName: option.name });
                          }
                        }}
                        className="sr-only"
                      />
                      <div className="flex items-center gap-4">
                        <div
                          aria-hidden="true"
                          className={`h-10 w-10 rounded-full flex items-center justify-center font-bold transition-colors ${isSelected ? 'bg-[var(--cds-primary)] text-white' : 'bg-gray-100 text-[var(--cds-text-tertiary)]'}`}
                        >
                          {option.displayName.charAt(0)}
                        </div>
                        <div>
                          <h3
                            className={`font-semibold transition-colors ${isSelected ? 'text-[var(--cds-primary)]' : 'text-[var(--cds-text-primary)]'}`}
                          >
                            <label
                              htmlFor={optionId}
                              className="cursor-pointer after:absolute after:inset-0"
                            >
                              {option.displayName}
                            </label>
                          </h3>
                          <p
                            id={descriptionId}
                            className="text-xs text-[var(--cds-text-secondary)] font-mono mt-0.5"
                          >
                            {option.name}
                          </p>
                        </div>
                      </div>

                      {isSelected && (
                        <div
                          aria-hidden="true"
                          className="h-6 w-6 rounded-full bg-[var(--cds-primary)] text-white flex items-center justify-center"
                        >
                          <svg
                            className="w-3.5 h-3.5"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={3}
                          >
                            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                          </svg>
                        </div>
                      )}
                    </Card>
                  );
                })}
              </div>
            </fieldset>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-6 rounded-lg bg-red-50 p-4 border border-red-100 flex gap-3">
          <div className="text-[var(--cds-error)] mt-0.5">
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
          </div>
          <div className="flex-1">
            <h4 className="text-sm font-semibold text-[var(--cds-error)] mb-1">
              Error loading profiles
            </h4>
            <p className="text-sm text-red-700 mb-2">{error}</p>
          </div>
        </div>
      )}

      <div className="flex justify-end pt-4 border-t border-[var(--cds-divider)]">
        <Button
          disabled={!selectedUser}
          onClick={() => {
            if (selectedUser) {
              onSelect(selectedUser);
            }
          }}
          size="lg"
          icon={
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          }
        >
          Proceed to Validation
        </Button>
      </div>
    </div>
  );
}
