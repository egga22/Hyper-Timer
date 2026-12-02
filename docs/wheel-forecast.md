# Wheel forecast format

Give this page to an AI agent along with the event to predict, the timer's planned start, and the available timing evidence. Ask it to model when the matching Gmail message is expected to arrive. Wheel uses that forecast for its wedges and uses Gmail for the actual result.

```json
{
  "version": 1,
  "start": "2027-03-03T00:00:00-06:00",
  "intervals": [
    { "end": "2027-03-04T00:00:00-06:00", "ratePerHour": 0.0063 },
    { "end": "2027-03-05T00:00:00-06:00", "ratePerHour": 0.0175 },
    { "end": "2027-03-06T00:00:00-06:00", "ratePerHour": 0.0169 }
  ],
  "tailRatePerHour": 0.008
}
```

Use chronological timestamps with an explicit UTC offset or `Z`. The first interval starts at `start`. Each later one starts where the previous one ends. Use intervals as short as a minute, or longer intervals wherever the rate stays constant. The final rate applies indefinitely. All rates must be finite and positive. Put the forecast start at or before the timer start.

Rates express conditional arrival odds. To give a period of length `hours` a conditional chance `q` given that the email has yet to arrive when the period starts, use `-ln(1 - q) / hours`. If you start with unconditional window weights, allocate some probability to the tail, then divide each window's unconditional mass by the probability still remaining at the start of that window before converting it. A constant positive rate inside a window spreads its odds across shorter spins.

For example, the rates above approximate absolute arrival probabilities of 14%, 29.5%, and 19% for Wednesday, Thursday, and Friday, with the rest left for later. Real weights should reflect the user's evidence.

Use a positive tail even if you think a late arrival is very unlikely. Wheel rejects gaps, zero rates, and certainty at any finite time. Set the timer's cutoff independently. A cutoff ends monitoring for the run while leaving the probability model intact.

Wheel measures the probability mass from the end of the previous spin sequence through the start of the next, conditional on the event remaining unconfirmed at the start of the previous spin. The first spin uses the timer's start as both previous times. The spin window includes quiet schedule periods.
