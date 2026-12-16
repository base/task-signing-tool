import { useEffect, useState } from 'react';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { SectionHeader } from './ui/SectionHeader';

export interface ConfigOption {
  name: string;
  displayName: string;
}

interface UserSelectionProps {
  network: string;
  upgradeId: string;
  onSelect: (cfg: ConfigOption) => void;
}

export function UserSelection({ network, upgradeId, onSelect }: UserSelectionProps) {
  const requestKey =
    network && upgradeId ? JSON.stringify([network.toLowerCase(), upgradeId]) : null;
  const [fetchState, setFetchState] = useState<{
    key: string;
    users: ConfigOption[];
    error: string;
  } | null>(null);
  const [selection, setSelection] = useState<{ key: string; user: ConfigOption } | null>(null);

  const isCurrentResult = requestKey !== null && fetchState?.key === requestKey;
  const loadingUsers = requestKey !== null && !isCurrentResult;
  const availableUsers = isCurrentResult ? fetchState.users : [];
  const error = isCurrentResult ? fetchState.error : '';
  const selectedUser = requestKey !== null && selection?.key === requestKey ? selection.user : null;

  useEffect(() => {
    if (!requestKey) return;

    const controller = new AbortController();

    const fetchAvailableUsers = async () => {
      try {
        const params = new URLSearchParams({
          network: network.toLowerCase(),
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
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') return;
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

    return () => {
      controller.abort();
    };
  }, [network, upgradeId, requestKey]);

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
            availableUsers.map(option => {
              const isSelected = selectedUser?.name === option.name;

              return (
                <Card
                  key={option.name}
                  interactive
                  selected={isSelected}
                  aria-pressed={isSelected}
                  onClick={() => {
                    if (requestKey) {
                      setSelection({ key: requestKey, user: option });
                    }
                  }}
                  className="flex items-center justify-between"
                >
                  <div className="flex items-center gap-4">
                    <div
                      className={`h-10 w-10 rounded-full flex items-center justify-center font-bold transition-colors ${isSelected ? 'bg-[var(--cds-primary)] text-white' : 'bg-gray-100 text-[var(--cds-text-tertiary)]'}`}
                    >
                      {option.displayName.charAt(0)}
                    </div>
                    <div>
                      <h3
                        className={`font-semibold transition-colors ${isSelected ? 'text-[var(--cds-primary)]' : 'text-[var(--cds-text-primary)]'}`}
                      >
                        {option.displayName}
                      </h3>
                      <p className="text-xs text-[var(--cds-text-secondary)] font-mono mt-0.5">
                        {option.name}
                      </p>
                    </div>
                  </div>

                  {isSelected && (
                    <div className="h-6 w-6 rounded-full bg-[var(--cds-primary)] text-white flex items-center justify-center">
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
            })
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
