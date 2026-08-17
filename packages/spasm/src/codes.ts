/**
 * The diagnostic code registry. Every diagnostic carries one of these codes
 * (`Message.code`), printed tsc-style in the formatted output
 * (`error SP2001: ...`) - a stable, searchable identity that survives message
 * rewording, and the hook for a future error-reference page and LSP
 * diagnostics.
 *
 * Codes are append-only: never renumber or reuse one. The numbering is
 * loosely grouped for the reader's benefit (1xxx lexing/parsing, 2xxx
 * symbols/values/evaluation, 3xxx encoding/layout/segments, 4xxx macros,
 * 5xxx modules) but the grouping carries no meaning - match on the code, not
 * the range.
 */
export const Codes = {
	// 1xxx - lexing and parsing
	Expected: "SP1001",
	StrayConditionalKeyword: "SP1002",
	UnknownEscape: "SP1003",
	MixedAggregateEntries: "SP1004",

	// 2xxx - symbols, values, and evaluation
	UndefinedSymbol: "SP2001",
	AlreadyDefined: "SP2002",
	AlreadyExported: "SP2003",
	ExportNeverDefined: "SP2004",
	NotAFunction: "SP2005",
	FunctionArity: "SP2006",
	ApplicationTooDeep: "SP2007",
	ExpectedNumber: "SP2008",
	DivisionByZero: "SP2009",
	NegativeShift: "SP2010",
	CharacterNotSingleByte: "SP2011",
	ScopeResolutionOnValue: "SP2012",
	// SP2013, SP2016, SP2019, SP2020 are burned: they belonged to the first
	// `.attributes`/`.sizeof`/`size:` checks, removed while attribute semantics
	// were unsettled (the builtins returned under new codes, SP2063/SP2078).
	UnknownAttributeKey: "SP2014",
	OnlyLabelsHaveAttributes: "SP2015",
	// SP2017 is burned: it rejected a dictionary literal outside the right-hand
	// side of a `=`, a restriction that went away when dictionaries became
	// ordinary values.
	DictionaryIsAValue: "SP2018",
	SizeAlreadySet: "SP2021",
	FunctionAsData: "SP2022",
	OnlyDefinitionExportable: "SP2023",
	DuplicateDictKey: "SP2024",
	NoSuchDictKey: "SP2025",
	NotADictionary: "SP2026",
	SelfReferentialDict: "SP2027",
	DictionaryTooDeep: "SP2028",
	DictionaryAsData: "SP2029",
	LocalLabelExported: "SP2030",
	NoSuchAnonymousLabel: "SP2031",
	RuntimeOnlyTerm: "SP2032",
	RuntimeInStaticConstruct: "SP2033",
	DumpPosition: "SP2034",
	UnknownCpuKey: "SP2035",
	DebugItemType: "SP2036",
	DbgChannelType: "SP2037",
	NoDebugChannel: "SP2038",
	NotAList: "SP2039",
	ListIndexOutOfRange: "SP2040",
	ListAsData: "SP2041",
	LengthType: "SP2042",
	EncodeType: "SP2043",
	UnknownEncoding: "SP2044",
	EncodeError: "SP2045",
	UnknownTargetKey: "SP2046",
	IndexType: "SP2047",
	HasKeyType: "SP2048",
	BuiltinKeywords: "SP2049",
	SliceType: "SP2050",
	ConcatType: "SP2051",
	RangeTooLarge: "SP2052",
	EntriesType: "SP2053",
	ReduceEmpty: "SP2054",
	ForIterableType: "SP2055",
	RepeatCount: "SP2056",
	ScopeNeedsName: "SP2057",
	AddressRange: "SP2058",
	AddressOperator: "SP2059",
	AddressAddAddress: "SP2060",
	AddressComparison: "SP2061",
	AddressCtorType: "SP2062",
	SizeofType: "SP2063",
	AddrsizeType: "SP2064", // burned: `.addrsize(x)` retired for `.attributes`
	IntegerType: "SP2065",
	LabelRequiresAddress: "SP2066",
	AddressInImmediate: "SP2067",
	IntegerOperand: "SP2068",
	ForcedModeUnavailable: "SP2069",
	AddressAsData: "SP2070",
	AddrRequiresAddress: "SP2071",
	AssertionFailed: "SP2072",
	AssertConditionType: "SP2073",
	AssertMessageType: "SP2074",
	AddrspaceType: "SP2075", // burned: `.addrspace(x)` retired for `.attributes`
	AddressSpaceMismatch: "SP2076",
	SegmentAttributeConflict: "SP2077",
	AttributesType: "SP2078",
	ReadFromWriteOnly: "SP2079",
	WriteToReadOnly: "SP2080",
	SetOfNonVariable: "SP2081",
	SetBeforeVar: "SP2082",
	VariableExported: "SP2083", // burned: `.export .var` allowed after all

	// 3xxx - encoding, layout, and segments
	UnknownMnemonic: "SP3001",
	TooManyOperands: "SP3002",
	NoSuchAddressingMode: "SP3003",
	ByteOutOfRange: "SP3004",
	WordOutOfRange: "SP3005",
	BranchOutOfRange: "SP3006",
	OperandType: "SP3007",
	OrgRequiresNumber: "SP3008",
	ResRequiresNumber: "SP3009",
	ResOverflow: "SP3010",
	UnknownSegment: "SP3011",
	CircularPlacement: "SP3012",
	PlacedMoreThanOnce: "SP3013",
	NeverPlaced: "SP3014",
	DiscardedButPlaced: "SP3015",
	AlreadyDiscarded: "SP3016",
	EmplacedContent: "SP3017",
	EmitInsideEmplaced: "SP3018",
	StringInWord: "SP3019",
	IfConditionType: "SP3020",
	ErrorMessageType: "SP3021",
	UserError: "SP3022",
	DidNotConverge: "SP3023",
	PopEmpty: "SP3024",
	PopNotAllowed: "SP3025",
	UnpoppedValue: "SP3026",
	SegmentNameType: "SP3027",
	NoCurrentSegment: "SP3028",
	BuiltinArity: "SP3029",
	OperandValueOfRegister: "SP3030",
	NoRegisterOperand: "SP3031",
	OperandWholeOnly: "SP3032",
	OperandValueType: "SP3033",
	ComparisonTypeMismatch: "SP3034",
	OperandAsData: "SP3035",
	NullAsData: "SP3036",
	SegmentOutOfZeroPage: "SP3038",
	NameListNeedsSymbol: "SP3039",
	ModuleNotLaidOut: "SP3040", // burned: root content is always laid out
	GroupNotClosed: "SP3041",
	GroupNotOpen: "SP3042",
	GroupCrossesBlock: "SP3043",
	LibraryRootContent: "SP3044",
	LibraryImportsSideEffects: "SP3045",
	LibraryPlacement: "SP3046",
	WeakOperand: "SP3047",

	// 6xxx - lints (warnings)
	UnusedSymbol: "SP6001",
	UnusedImport: "SP6002",
	IgnoreOfUsed: "SP6003",
	IgnoreOfUnknown: "SP6004",

	// 4xxx - macros
	MacroAlreadyDefined: "SP4001",
	UnknownMacro: "SP4002",
	MacroArity: "SP4003",
	OutArgumentShape: "SP4004",
	OutNeverDefined: "SP4005",
	ParamNeedsOut: "SP4006",
	ParamDefinedInArm: "SP4007",
	ExpansionTooDeep: "SP4008",
	DirectiveInMacroBody: "SP4009",
	DirectiveInIfArm: "SP4010",
	ShapedArgumentInExpression: "SP4011",
	ArgumentMustBeIdentifier: "SP4012",
	UndefinedInMacroBody: "SP4013",
	DefaultParamOrder: "SP4014",
	OutParamDefault: "SP4015",
	PositionalAfterKeyword: "SP4016",
	UnknownKeywordArg: "SP4017",
	DuplicateArg: "SP4018",
	MissingArg: "SP4019",
	KeywordArgsOnInstruction: "SP3037",
	DirectiveInForBody: "SP4020",
	DirectiveInScope: "SP4021",

	// 5xxx - modules
	ImportCycle: "SP5001",
	ModuleReadFailed: "SP5002",
	ModuleResolveFailed: "SP5003",
} as const;

/** One of the `Codes` values ("SP1001", ...). */
export type Code = (typeof Codes)[keyof typeof Codes];
