import { Box, IconButton, Spinner } from 'orca'

export function RefreshButton({ label, busyLabel, disabled, onPress }) {
  return <Box direction="row" width={24} height={24} align="center" justify="center" shrink={false}>
    {busyLabel ? <Spinner label={busyLabel} labelHidden />
      : <IconButton icon="refresh" size="xs" label={label} disabled={disabled} onPress={onPress} />}
  </Box>
}
