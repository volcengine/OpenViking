export function UnavailableReason({
  reason,
  className = 'ov-viking-bot__unavailable',
}: {
  reason?: string;
  className?: string;
}) {
  return reason ? (
    <p className={className} role="status">
      {reason}
    </p>
  ) : null;
}
