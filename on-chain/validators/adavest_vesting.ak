//// AdaVest linear vesting validator.
////
//// Thin wrapper (level Use) over the ContractsLibrary linear vesting logic
//// (contracts-library-aiken v0.2.0, contracts_library/vesting/linear).
//// It dispatches on the redeemer and delegates to the reusable predicates,
//// exactly like the reference validator
//// onchain/validators/linear_vesting.ak in contracts-library v0.2.0.
////
//// Instance parameters live in the datum, per docs/vesting/spec.md section 3.1
//// of contracts-library: beneficiary + locker (pluggable Credentials) and
//// the schedule (start_time, end_time, recovery_time, POSIX
//// milliseconds). The datum is inline and immutable: every continuing output
//// must reproduce it byte-for-byte at the same full address.
////
//// Vesting math (spec section 3.3): vested = 0 if now <= start, T if
//// now >= end, else floor(T * (now - start) / (end - start)). now is the
//// lower bound of the transaction validity range.

use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets.{Assets, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, find_input,
  placeholder,
}
use contracts_library/vesting/linear.{
  validate_cancel, validate_claim, vested_quantity,
}
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}

validator adavest_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// Fixtures mirror the reference suite in contracts-library-aiken v0.2.0
// (lib/contracts_library/vesting/linear.test.ak), but every spend below
// goes through this wrapper spend handler, so the tests prove the
// validator AdaVest actually deploys, not just the library predicates.

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// Single-asset (ada) schedule: 100 lovelace over [1000, 2000], recovery 3000.
fn datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn own_ref() -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: 0 }
}

fn input_with(d: VestingDatum, value: Assets, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output: Output {
      address: from_script(own_script),
      value,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn output_with(d: VestingDatum, value: Assets) -> Output {
  Output {
    address: from_script(own_script),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn tx_with(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

// The vesting formula, pinned directly: 0 at/before start, half at the
// midpoint, full at/after end.
test vested_quantity_formula() {
  vested_quantity(100, 1000, 2000, 1000) == 0
    && vested_quantity(100, 1000, 2000, 999) == 0
    && vested_quantity(100, 1000, 2000, 1500) == 50
    && vested_quantity(100, 1000, 2000, 2000) == 100
    && vested_quantity(100, 1000, 2000, 2500) == 100
}

// 1. Claim before start is rejected: nothing has vested, so taking any of
// the 100 lovelace (keeping only 50) must fail.
test claim_before_start_rejected() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(
    500,
    [input],
    [output_with(datum(), from_lovelace(50))],
    [beneficiary_key],
  )
  adavest_vesting.spend(Some(datum()), Claim, own_ref(), tx)
}

// Before start a claim that keeps everything locked is still accepted:
// vested is 0, so the required remainder is the full total.
test claim_before_start_keeps_all_ok() {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(
    500,
    [input],
    [output_with(datum(), from_lovelace(100))],
    [beneficiary_key],
  )
  adavest_vesting.spend(Some(datum()), Claim, own_ref(), tx)
}

// 2. Partial claim follows the formula: at now=1500 exactly half (50) has
// vested, so keeping 50 locked passes, and the other 50 may leave.
test partial_claim_follows_formula_ok() {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum(), from_lovelace(50))],
    [beneficiary_key],
  )
  adavest_vesting.spend(Some(datum()), Claim, own_ref(), tx)
}

// The same partial claim keeping less than the required remainder fails.
test partial_claim_below_remainder_rejected() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum(), from_lovelace(49))],
    [beneficiary_key],
  )
  adavest_vesting.spend(Some(datum()), Claim, own_ref(), tx)
}

// 3. Full claim after end: no continuing output is required, the whole
// bundle may be taken.
test full_claim_after_end_ok() {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(2500, [input], [], [beneficiary_key])
  adavest_vesting.spend(Some(datum()), Claim, own_ref(), tx)
}

// Only the beneficiary may claim.
test claim_by_non_beneficiary_rejected() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(2500, [input], [], [locker_key])
  adavest_vesting.spend(Some(datum()), Claim, own_ref(), tx)
}

// 4. Cancel by the locker after recovery_time passes.
test cancel_by_locker_after_recovery_ok() {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [locker_key])
  adavest_vesting.spend(Some(datum()), Cancel, own_ref(), tx)
}

// Cancel at exactly recovery_time is rejected: the bound must be strictly
// after recovery_time.
test cancel_at_recovery_time_rejected() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(3000, [input], [], [locker_key])
  adavest_vesting.spend(Some(datum()), Cancel, own_ref(), tx)
}

// Cancel before recovery_time is rejected, even for the locker.
test cancel_before_recovery_rejected() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(2999, [input], [], [locker_key])
  adavest_vesting.spend(Some(datum()), Cancel, own_ref(), tx)
}

// Only the locker may cancel.
test cancel_by_non_locker_rejected() fail {
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [beneficiary_key])
  adavest_vesting.spend(Some(datum()), Cancel, own_ref(), tx)
}

// 5. The datum cannot be changed: a continuation that moves end_time (or
// anything else) is not a continuation of this instance, so the spend fails.
test datum_cannot_change_rejected() fail {
  let mutated = VestingDatum { ..datum(), end_time: 1100 }
  let input = input_with(datum(), from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(mutated, from_lovelace(50))],
    [beneficiary_key],
  )
  adavest_vesting.spend(Some(datum()), Claim, own_ref(), tx)
}
